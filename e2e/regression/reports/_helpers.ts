import { expect, type Locator, type Page } from '@playwright/test';
import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import { expectStatus, type Api, acceptOrder } from '../support/api';
import { captureDownload, csvRecords, parseCsv, UTF8_BOM, type CapturedFile } from '../support/files';
import { db, orderVersion, vendorVersion, companyVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { RUN } from '../support/env';
import { exportNameToken, gstin, isoDate, pan, todayIST, uniqueCode, uniqueName } from '../support/ids';
import { PROVISION_WAIT_MS, provisionTenant, portalLogin, type Role, type Tenant } from '../support/tenants';
import { asApi, expectApiNotThrottled, expectNotThrottled, makeBoq, open, testAddress, userOf } from '../orders/_helpers';
import { expectOwnBucket } from '../security/_helpers-b';
import { storage } from '../documents/_helpers';
import {
  RS,
  addPaise,
  invoiceBody,
  seedProject,
  tanOf,
  type BillRef,
  type InvoiceInput,
  type InvoiceRef,
  type OrderRef,
  type ProjectRef,
  type VendorKind,
  type VendorRef,
  type World,
} from '../money/_helpers';
import { pastPaymentChain, submittedBeforePayment } from '../support/decisions';

/**
 * Module-local helpers for T-RPT: the Reports Center, every export and every printable output
 * (plan `50-money-documents-reports.md`, T-RPT).
 *
 * **Plan deviations written once, here.**
 *
 * - **A world per worker, not the pooled tenant.** The pooled `reports` tenant is written to by every worker at once,
 *   and the money rows compare tenant-wide figures (the ageing buckets, the by-month totals, the rollup) with the API
 *   at assertion time. So the first test on a worker builds FX-CO for that worker alone (`world()`): the company
 *   profile (a GSTIN of state 27, its PAN, a synthetic TAN, an address), the provisional catalogue, and the projects
 *   KOR-01 "Koramangala office fit-out" (client Nilgiri Tech Pvt Ltd) and KOR-02. Tests on one worker run in order,
 *   so nothing else writes to a world while a test reads it. Vendors, orders, bills, invoices and files are built per
 *   test and found by their own unique number or name, never by a count.
 * - **Seeded tenants are read, never written.** Where the plan names FX-SEED and the row only compares a screen with
 *   the API or the database (the report runs, the report exports, the Leads, Projects, BOQ and Variations files), the
 *   test reads the seeded Bhitarang or Samarachana tenant, signed in as its seeded login. A row that stars a
 *   report, files a document or changes the preferences uses the world, because a star is a write. The report run
 *   rows run as a director (finance holds `view_analytics` only since CF-RG-79's fix); the seeded tenants have no director login, so
 *   their report rows sign in as the seeded administrator, who holds it. A seeded count a row pins is the seed's own.
 * - **Setup roles.** A vendor and its tax profile are made by `proc` and `finance`; orders by `proc` and approved by
 *   `finance` (the default chain's stage; the plan's director is entitled only where a stage names it); a bill is sent
 *   by a vendor login and acknowledged by `finance`; a payment, a holding and an invoice are `finance`'s; files are
 *   uploaded by `site`. None of that goes through a role the plan's fixed branch would refuse (RPT-B-1).
 * - **Rate limit (rule 11).** Every direct API call a test or a builder makes goes through `asApi`, which files the call
 *   under the running test's own browser address and the server key. Three things do not: the pages a test opens (the
 *   web app's own server reaches the API from its container, so they cannot carry an address), the invites and
 *   redemptions inside `provisionTenant` and `portalLogin` (`support/tenants.ts`, shared with every module), and the
 *   platform operator's calls in `admin/_helpers.ts`. None of them is a failed sign-in, which is what a bucket counts.
 *   One probe (`expectOwnBucket`, in T-RPT-022) shows the per-test bucket is charged.
 * - **Dates.** "Today" is `todayIST()`; the file names carry the IST day the export route reads from the same clock.
 */

export {
  RS,
  asApi,
  expectApiNotThrottled,
  expectNotThrottled,
  expectOwnBucket,
  gstin,
  isoDate,
  open,
  testAddress,
  todayIST,
  uniqueName,
  userOf,
};
export type { BillRef, InvoiceInput, InvoiceRef, OrderRef, ProjectRef, VendorKind, VendorRef, World };

/** A `beforeAll` that provisions an own tenant: the platform ceiling's worst case plus three minutes of building. */
export const PROVISION = PROVISION_WAIT_MS + 180_000;
/** The page-level "API unreachable" state. */
export const UNREACHABLE = 'We can’t reach Construct-O-Genie right now';
/** A wide window: a row control in a priority-3 column is hidden below 1100 px (CF-RG-35). */
export const WIDE = { width: 1700, height: 1000 } as const;

export const BHITARANG = DEMO_TENANTS.find((t) => t.slug === 'bhitarang-interiors');
export const SAMARACHANA = DEMO_TENANTS.find((t) => t.slug === 'samarachana-fitouts');
if (BHITARANG === undefined || SAMARACHANA === undefined) throw new Error('the demo tenants are not in scripts/demo-principals.mjs');

// ------------------------------------------------------------ the world --

const STAFF: readonly Role[] = ['admin', 'proc', 'finance', 'accountant', 'director', 'sales', 'site', 'engineer', 'zero'];

export interface RptWorld extends World {
  /** The company's address as set on the profile. */
  readonly address: string;
}

const COMPANY_ADDRESS = 'Plot 14, Baner Road, Pune, Maharashtra 411045';

/** FX-CO, for a tenant that is ready: company profile, provisional catalogue, KOR-01 and KOR-02. */
async function furnish(tenant: Tenant, label: string, withTan = true): Promise<RptWorld> {
  const admin = asApi(userOf(tenant, 'admin'));
  const company = { gstin: gstin(`co:${tenant.slug}`, '27'), pan: pan(`co:${tenant.slug}`, 'C'), tan: tanOf(tenant.slug) };
  expectStatus(
    await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), gstin: company.gstin, pan: company.pan, ...(withTan ? { tan: company.tan } : {}), address: COMPANY_ADDRESS, phone: '+91 20 5550 0101', email: `accounts.${label}@regress.example` }),
    [200, 204],
    'set the company profile',
  );
  expectStatus(await admin.post('/api/v1/settings/tax/statutory-values'), [200, 201], 'load the provisional statutory values');
  const project = await seedProject(admin, 'KOR-01', 'Koramangala office fit-out', 'Nilgiri Tech Pvt Ltd');
  const project2 = await seedProject(admin, 'KOR-02', 'Whitefield lab fit-out', 'Sahyadri Labs Pvt Ltd');
  return { tenant, project, project2, company, address: COMPANY_ADDRESS, login: null, loginMade: null };
}

let shared: Promise<RptWorld> | null = null;

/** This worker's FX-CO, built once (its first caller pays the provisioning). */
export function world(): Promise<RptWorld> {
  shared ??= (async () => furnish(await provisionTenant(`reports w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, STAFF), 'main'))();
  return shared;
}

/** A tenant of one test's own (FX-EMPTY, FX-FY and the like): furnished, or with only what is asked. */
export async function ownWorld(testInfo: { timeout: number; setTimeout: (ms: number) => void; title: string }, roles: readonly Role[], o: { tan?: boolean; furnished?: boolean } = {}): Promise<RptWorld> {
  testInfo.setTimeout(testInfo.timeout + PROVISION_WAIT_MS + roles.length * 2_000 + 60_000);
  const tenant = await provisionTenant(`reports ${testInfo.title.split(' ')[0] ?? 'own'}`, roles);
  if (o.furnished === false) {
    const admin = asApi(userOf(tenant, 'admin'));
    const company = { gstin: gstin(`co:${tenant.slug}`, '27'), pan: pan(`co:${tenant.slug}`, 'C'), tan: tanOf(tenant.slug) };
    expectStatus(await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), gstin: company.gstin, pan: company.pan, tan: company.tan, address: COMPANY_ADDRESS }), [200, 204], 'set the company profile');
    return { tenant, project: { id: '', code: '', name: '', clientName: '' }, project2: { id: '', code: '', name: '', clientName: '' }, company, address: COMPANY_ADDRESS, login: null, loginMade: null };
  }
  return furnish(tenant, tenant.slug, o.tan !== false);
}

export function as(w: { tenant: Tenant }, role: Role): Api {
  return asApi(userOf(w.tenant, role));
}

// -------------------------------------------------------------- vendors --

const VENDOR_BASE: Record<VendorKind, string> = {
  C: 'Kaveri Buildcon Pvt Ltd',
  I: 'Ramesh Kumar Mistry',
  N: 'Deccan Roadlines',
  X: 'Shree Ganesh Fabricators',
  T: 'Veerabhadra Freight Carriers',
};

const made = new Map<string, number>();

/** The plan's vendors, built per test: V-C company, V-I individual, V-N no TDS section, V-X no PAN. `name` replaces the base name. */
export async function makeVendor(w: { tenant: Tenant }, kind: VendorKind, testId: string, o: { tag?: string; name?: string } = {}): Promise<VendorRef & { gstin: string }> {
  const tag = o.tag ?? '';
  const key = `${w.tenant.id}:${testId}:${kind}:${tag}`;
  const n = (made.get(key) ?? 0) + 1;
  made.set(key, n);
  const suffix = n === 1 ? '' : ` ${String(n)}`;
  const seed = `${testId}:${kind}${tag}${suffix}:${RUN}`;
  const name = o.name ?? uniqueName(`${VENDOR_BASE[kind]}${tag === '' ? '' : ` ${tag}`}${suffix}`, testId);
  const code = uniqueCode('VEN', `${testId}${kind}${tag}${suffix}`, 40);
  const holder = kind === 'I' ? 'P' : kind === 'C' || kind === 'T' ? 'C' : 'F';
  const vendorPan = kind === 'X' ? null : pan(seed, holder);
  const vendorGstin = gstin(seed, '29', holder);
  const body = { name, code, gstin: vendorGstin, ...(vendorPan === null ? {} : { pan: vendorPan }) };
  const created = expectStatus(await as(w, 'proc').post<{ id: string }>('/api/v1/purchase-orders/vendors', body), 201, `create vendor ${name}`);
  if (kind !== 'N') {
    const constitution = kind === 'I' ? 'individual' : kind === 'X' ? 'firm' : 'company';
    expectStatus(
      await as(w, 'finance').put(`/api/v1/purchase-orders/vendors/${created.id}/tds-profile`, { expectedVersion: await vendorVersion(created.id), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution }),
      200,
      `set the TDS profile of ${name}`,
    );
  }
  return { id: created.id, name, code, kind, pan: vendorPan, gstin: vendorGstin };
}

// --------------------------------------------------------------- orders --

/** An approved order of one line and no GST: the gross is exactly `grossPaise` (default ₹5,00,000.00). */
export async function makeOrder(
  w: { tenant: Tenant; project: ProjectRef },
  vendor: VendorRef,
  o: { projectId?: string | null; grossPaise?: string; state?: 'draft' | 'approved' } = {},
): Promise<OrderRef> {
  const proc = as(w, 'proc');
  const projectId = o.projectId === undefined ? w.project.id : o.projectId;
  const created = expectStatus(
    await proc.post<{ id: string; number: string; version: number; gross: string }>('/api/v1/purchase-orders', {
      vendorId: vendor.id,
      ...(projectId === null ? {} : { projectId }),
      lines: [
        { description: 'Gypsum partition and false ceiling, as per BOQ', hsnSac: '9954', quantityWhole: 1, quantityMillionths: 0, unitRate: o.grossPaise ?? RS(500_000), gstRate: 0 },
      ],
    }),
    201,
    'raise the order',
  );
  if ((o.state ?? 'approved') === 'draft') return { id: created.id, number: created.number, gross: created.gross };
  expectStatus(await proc.post(`/api/v1/purchase-orders/${created.id}/submit`, { expectedVersion: created.version }), 200, `submit ${created.number}`);
  expectStatus(await as(w, 'finance').post(`/api/v1/purchase-orders/${created.id}/approve`, { expectedVersion: await orderVersion(created.id) }), 200, `approve ${created.number}`);
  return { id: created.id, number: created.number, gross: created.gross };
}

// ---------------------------------------------------------------- bills --

const linked = new Set<string>();

/** The world's one vendor login, linked to every vendor a test builds. */
async function vendorLogin(w: RptWorld, vendor: VendorRef): Promise<string> {
  w.loginMade ??= (async () => {
    const created = await portalLogin(w.tenant, 'vendor', vendor.id, `Reports vendor ${w.tenant.slug}`);
    w.login = created;
    linked.add(`${w.tenant.id}:${vendor.id}`);
    return created;
  })();
  const login = await w.loginMade;
  const key = `${w.tenant.id}:${vendor.id}`;
  if (!linked.has(key)) {
    expectStatus(
      await as(w, 'admin').post(`/api/v1/settings/vendor-accounts/${login.principalId}/vendors`, { vendorId: vendor.id }),
      [200, 201, 204],
      `link ${vendor.name} to the vendor login`,
    );
    linked.add(key);
  }
  return login.email;
}

let billSeq = 0;

interface BillSpec {
  readonly kind: VendorKind;
  readonly taxable: string;
  readonly gst: string;
  readonly submittedOnly?: boolean;
  readonly vendor?: VendorRef;
  readonly order?: OrderRef;
  readonly projectId?: string | null;
  readonly dueOn?: string;
  readonly orderGross?: string;
  readonly vendorName?: string;
}

/** FX-BILL: the vendor, an approved order, the vendor's bill `KB/<testId>/<n>`, and (unless `submittedOnly`) finance's acknowledgement. */
export async function fxBill(w: RptWorld, testId: string, s: BillSpec): Promise<BillRef> {
  const vendor = s.vendor ?? (await makeVendor(w, s.kind, testId, s.vendorName === undefined ? {} : { name: s.vendorName }));
  const order = s.order ?? (await makeOrder(w, vendor, { projectId: s.projectId === undefined ? w.project.id : s.projectId, ...(s.orderGross === undefined ? {} : { grossPaise: s.orderGross }) }));
  billSeq += 1;
  const number = `KB/${testId}/${String(billSeq)}`;
  const login = await vendorLogin(w, vendor);
  const claimed = addPaise(s.taxable, s.gst);
  await acceptOrder(login, order.id);
  const sent = expectStatus(
    await asApi(login).post<{ id: string; billNumber: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: order.id, billNumber: number, amountClaimed: claimed, narrative: 'Running bill' }),
    201,
    `submit bill ${number}`,
  );
  const bill: BillRef = { id: sent.id, billNumber: sent.billNumber, orderId: order.id, orderNumber: order.number, vendor, claimed };
  if (s.submittedOnly !== true) {
    expectStatus(
      await as(w, 'finance').post(`/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: s.taxable, gstAmount: s.gst, dueOn: s.dueOn ?? isoDate(15) }),
      200,
      `acknowledge ${number}`,
    );
    await pastPaymentChain(bill.id);
  }
  return bill;
}

/** A payment through the API that must succeed; returns the voucher. */
export async function pay(w: RptWorld, billId: string, paidOn: string, reference = `UTR SBIN0001234567`): Promise<{ id: string; number: string }> {
  await submittedBeforePayment(billId, paidOn);
  return expectStatus(await as(w, 'finance').post<{ id: string; number: string }>(`/api/v1/money/bills/${billId}/pay`, { paidOn, reference }), 201, `pay ${billId}`);
}

export async function holding(w: RptWorld, orderId: string, rateBp: number): Promise<{ id: string }> {
  return expectStatus(await as(w, 'finance').post<{ id: string }>('/api/v1/purchase-orders/retention', { purchaseOrderId: orderId, retentionRateBp: rateBp }), 201, 'record the holding');
}

export async function release(w: RptWorld, holdingId: string, releasedOn: string): Promise<void> {
  expectStatus(await as(w, 'finance').post(`/api/v1/money/retention/${holdingId}/release`, { releasedOn, reference: 'NEFT N2026RET01' }), [200, 201], 'release the holding');
}

/** FX-INV: an invoice raised by finance through the API. */
export async function raise(w: RptWorld, i: InvoiceInput): Promise<InvoiceRef> {
  const res = await as(w, 'finance').post<{ id: string; number: string; total: string }>('/api/v1/money/client-invoices', invoiceBody(w, i));
  expectStatus(res, 201, 'raise the invoice');
  return { id: res.body.id, number: res.body.number, total: res.body.total };
}

export async function receipt(w: RptWorld, invoiceId: string, amountPaise: string, receivedOn = todayIST()): Promise<void> {
  expectStatus(await as(w, 'finance').post(`/api/v1/money/client-invoices/${invoiceId}/receipts`, { receivedOn, amount: amountPaise, reference: 'UTR HDFC0004455667' }), 201, 'record the receipt');
}

// -------------------------------------------------------------- exports --

export interface Exported {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Buffer;
  readonly text: string;
  readonly url: string;
}

/** GET an export route as the signed-in page does: its cookie, no redirect followed. */
export async function getExport(page: Page, path: string): Promise<Exported> {
  const res = await page.context().request.get(path, { maxRedirects: 0 });
  const bytes = Buffer.from(await res.body());
  return { status: res.status(), headers: new Headers(res.headers()), bytes, text: bytes.toString('utf8'), url: res.url() };
}

/** The file a click on the Export control downloads. */
export async function downloadVia(page: Page, control: Locator): Promise<{ file: CapturedFile; text: string }> {
  const file = await captureDownload(page, async () => {
    await control.click();
  });
  return { file, text: file.bytes.toString('utf8') };
}

/** The toolbar's Export link on a list. */
export const toolbarExport = (page: Page): Locator => page.locator('main a.tb-export');

/** A page's own Export button (BOQ, Variations, Site controls, Recce, a report run). */
export const exportButton = (page: Page, name = 'Export'): Locator => page.locator('main').getByRole('link', { name, exact: true });

export interface Csv {
  readonly header: string[];
  readonly rows: string[][];
  readonly records: Array<Record<string, string>>;
}

/**
 * The CSV mechanics every file row asserts: a byte-order mark, CRLF line ends and nothing else (no bare LF outside a
 * quoted cell), and every row as wide as the header. Returns the parsed file.
 */
export function csvOf(text: string): Csv {
  expect(text.startsWith(UTF8_BOM), 'the file begins with a byte-order mark').toBe(true);
  expect(text.endsWith('\r\n'), 'the file ends with CRLF').toBe(true);
  const all = parseCsv(text);
  const { header, records } = csvRecords(text);
  for (const [i, r] of all.entries()) expect(r.length, `row ${String(i)} is as wide as the header`).toBe(header.length);
  // a bare LF outside a quoted cell would be a second line ending
  const outside = text.replace(/"(?:[^"]|"")*"/g, '""');
  expect(/(^|[^\r])\n/.test(outside), 'no bare LF outside a quoted cell').toBe(false);
  return { header, rows: all.slice(1), records };
}

/**
 * The route's own headers for a CSV (`export/[list]/route.ts`). `of` is the project code a scoped export's name carries
 * after the list (O-07, `fileNameFor`): `purchase-orders-<code>-<day>.csv`.
 */
export function expectCsvHeaders(x: Exported, name: string, of?: string): void {
  expect(x.status).toBe(200);
  expect(x.headers.get('content-type')).toBe('text/csv; charset=utf-8');
  expect(x.headers.get('cache-control')).toBe('no-store');
  const scope = of === undefined ? '' : `-${exportNameToken(of)}`;
  expect(x.headers.get('content-disposition')).toMatch(new RegExp(`^attachment; filename="${name}${scope}-\\d{4}-\\d{2}-\\d{2}\\.csv"$`));
}

/** The IST day a file name carries: today, whichever side of midnight the request fell. */
export function expectDay(suggested: string, name: string, before: string): void {
  const m = new RegExp(`^${name}-(\\d{4}-\\d{2}-\\d{2})\\.csv$`).exec(suggested);
  expect(m, `${suggested} is ${name}-<day>.csv`).not.toBeNull();
  expect([before, todayIST()], 'the file is named by the IST day').toContain(m?.[1]);
}

/** The plain-text answer of an export that refused (`plain()` in the route). */
export function expectPlain(x: Exported, status: number, message: string): void {
  expect(x.status).toBe(status);
  expect(x.headers.get('content-type')).toBe('text/plain; charset=utf-8');
  expect(x.text).toBe(`${message}\n`);
}

/** The one record whose `name` cell is `value`; fails with the cells when there is none or several. */
export function rowWhere(csv: Csv, name: string, value: string): Record<string, string> {
  const hit = csv.records.filter((r) => r[name] === value);
  expect(hit.length, `exactly one row has ${name} = ${value} (${csv.records.map((r) => r[name]).join(' | ')})`).toBe(1);
  return hit[0] as Record<string, string>;
}

// ---------------------------------------------------------- report pages --

/** The title of a run page or of the centre. */
export const title = (page: Page): Locator => page.locator('main header.pgh h1.pt');
export const sub = (page: Page): Locator => page.locator('main header.pgh p.ps');
export const crumbs = (page: Page): Locator => page.locator('main header.pgh nav[aria-label="Breadcrumb"] a');
/** A run's section heading, with the summary in its `.sub`. */
export const runSummary = (page: Page): Locator => page.locator('main [data-hero] h2.ct .sub');
export const runRows = (page: Page): Locator => page.locator('main [data-hero] table.tbl tbody tr');
export const runCount = (page: Page): Locator => page.locator('main [data-hero] .pager .count');
const catList = (page: Page): Locator => page.locator('nav.cat-list');
export const catLink = (page: Page, name: string): Locator => catList(page).getByRole('link', { name: new RegExp(`^${name}\\s*\\d*$`) });
export const reportLink = (page: Page, name: string): Locator => page.locator('table.tbl').getByRole('link', { name, exact: true });
export const starOf = (page: Page, name: string): Locator => page.getByRole('button', { name: new RegExp(`^(Favourite|Unfavourite) ${name}$`) });

/** The cells of every run row as text, in order. */
export async function runTable(page: Page): Promise<string[][]> {
  const rows = runRows(page);
  const n = await rows.count();
  const out: string[][] = [];
  for (let i = 0; i < n; i += 1) out.push((await rows.nth(i).locator('td').allInnerTexts()).map((c) => c.replace(/\s+/g, ' ').trim()));
  return out;
}

/** `5900000` → `₹59,000.00` in Indian grouping; digit grouping on a string, no number formed. */
export function inr(paise: string): string {
  const neg = paise.startsWith('-');
  const digits = neg ? paise.slice(1) : paise;
  const padded = digits.padStart(3, '0');
  const rupees = padded.slice(0, -2);
  const last3 = rupees.slice(-3);
  const rest = rupees.slice(0, -3);
  const grouped = rest === '' ? last3 : `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}`;
  return `${neg ? '−' : ''}₹${grouped}.${padded.slice(-2)}`;
}

/** The same, as the CSV's money cell: no rupee sign, and a plain hyphen for a negative figure. */
export const csvMoney = (paise: string): string => inr(paise).replace('₹', '').replace('−', '-');



/** The acknowledged, unpaid bills of a project (or the whole tenant), as the database holds them: what Payables ageing sums. */
export async function openBills(w: { tenant: Tenant }, projectId: string | null): Promise<{ total: string; count: number }> {
  const r = await db.one(
    `SELECT coalesce(sum(b.amount_claimed), 0)::text AS total, count(*)::int AS n
       FROM procurement.vendor_bills b JOIN procurement.purchase_orders o ON o.tenant_id = b.tenant_id AND o.id = b.purchase_order_id
      WHERE b.tenant_id = $1 AND b.state = 'acknowledged' AND b.paid_on IS NULL AND b.due_on IS NOT NULL
        AND ($2::uuid IS NULL OR o.project_id = $2::uuid)`,
    [w.tenant.id, projectId],
  );
  return { total: String(r['total']), count: Number(r['n']) };
}

// ----------------------------------------------------------- the fixtures --

/** W1: V-C, a bill of ₹50,000.00 + ₹9,000.00 GST with a 5% holding recorded first, paid on `paidOn`: TDS ₹1,000.00, retention ₹2,950.00, net ₹55,050.00. */
export async function w1(w: RptWorld, testId: string, paidOn = todayIST(), o: { vendorName?: string } = {}): Promise<{ bill: BillRef; voucher: { id: string; number: string }; holdingId: string }> {
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), ...(o.vendorName === undefined ? {} : { vendorName: o.vendorName }) });
  const held = await holding(w, bill.orderId, 500);
  const voucher = await pay(w, bill.id, paidOn);
  return { bill, voucher, holdingId: held.id };
}

export async function cancelInvoice(w: RptWorld, invoiceId: string, reason: string): Promise<void> {
  expectStatus(await as(w, 'finance').post(`/api/v1/money/client-invoices/${invoiceId}/cancel`, { reason }), [200, 201], 'cancel the invoice');
}

/** The UTC and the IST calendar day of a timestamp column, for a row of a table in a tenant. */
export async function daysOf(table: string, column: string, tenant: Tenant, id: string): Promise<{ utc: string; ist: string }> {
  const r = await db.one(
    `SELECT to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(${column} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist FROM ${table} WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
  return { utc: String(r['utc']), ist: String(r['ist']) };
}

/**
 * A date cell the product derives from a UTC timestamp (`createdAt.slice(0, 10)`, O-14): today it is the UTC day, and
 * once fixed it is the IST day. They are the same day except between 00:00 and 05:30 IST, so this holds in both
 * branches whenever it runs, and tells them apart when the two differ.
 */
export async function expectDayCell(cell: string, days: { utc: string; ist: string }, what: string): Promise<void> {
  await bug('O-14', {
    symptom: async () => {
      expect(cell, `${what} is the UTC day`).toBe(days.utc);
    },
    fixed: async () => {
      expect(cell, `${what} is the IST day`).toBe(days.ist);
    },
  });
}

const boqs = new Map<string, Promise<void>>();

/** The plan's BOQ on a project of the world (three lines, each with a cost rate), added once however many tests ask. */
export function ensureBoq(w: { tenant: Tenant }, project: ProjectRef): Promise<void> {
  const key = `${w.tenant.id}:${project.id}`;
  let made = boqs.get(key);
  if (made === undefined) {
    made = makeBoq(w.tenant, project.id).then(() => undefined);
    boqs.set(key, made);
  }
  return made;
}

/** Every item of a cursor-paged list, following `nextCursor` to its end. */
export async function allPages<T>(who: Api, path: string): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | null = null;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const res: { items: T[]; nextCursor: string | null } = expectStatus(
      await who.get<{ items: T[]; nextCursor: string | null }>(`${path}${sep}limit=200${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`),
      200,
      `list ${path}`,
    );
    out.push(...res.items);
    cursor = res.nextCursor;
  } while (cursor !== null);
  return out;
}

/** A quantity in millionths as a person reads it: Indian grouping, the fraction trimmed (`337000000` → `337`). */
export function qty(micros: string): string {
  const padded = micros.padStart(7, '0');
  const whole = padded.slice(0, -6);
  const fraction = padded.slice(-6).replace(/0+$/, '');
  const rest = whole.slice(0, -3);
  const grouped = rest === '' ? whole : `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${whole.slice(-3)}`;
  return fraction === '' ? grouped : `${grouped}.${fraction}`;
}

/** The Export item of a list header's ⋯ menu, opened. */
export async function kebabExport(page: Page): Promise<Locator> {
  await page.locator('main header.pgh details.kebab-wrap > summary').click();
  return page.locator('main header.pgh details.kebab-wrap').getByRole('menuitem', { name: 'Export', exact: true });
}

// ------------------------------------------------------------- the vault --

/** A synthetic PDF of exactly `size` bytes whose header names the seed, so two seeds never share a checksum. */
export function pdf(size: number, seed: string): Buffer {
  const head = Buffer.from(`%PDF-1.4\n% synthetic regression file: ${seed}\n`, 'utf8');
  const tail = Buffer.from('\n%%EOF\n', 'utf8');
  if (size < head.length + tail.length) throw new Error(`a PDF of ${String(size)} bytes cannot hold its header`);
  const body = Buffer.alloc(size - head.length - tail.length, 0x20);
  for (let i = 0; i < body.length; i += 64) body.write(`obj ${String(i)}`, i, 'latin1');
  return Buffer.concat([head, body, tail]);
}

export interface Filed {
  readonly id: string;
  readonly fileName: string;
  readonly objectKey: string;
}

/** The first two steps of an upload, as the role given: ask for a form and post the bytes to storage. The object exists; nothing is registered. */
export async function stageUpload(who: Api, o: { fileName: string; bytes: Buffer }): Promise<string> {
  const form = expectStatus(
    await who.post<{ objectKey: string; url: string; fields: Record<string, string> }>('/api/v1/workflow/documents/uploads', { fileName: o.fileName, contentType: 'application/pdf', sizeBytes: o.bytes.length }),
    201,
    `start the upload of ${o.fileName}`,
  );
  const body = new FormData();
  for (const [name, value] of Object.entries(form.fields)) body.append(name, value);
  body.append('file', new Blob([new Uint8Array(o.bytes)]), o.fileName);
  const stored = await fetch(form.url, { method: 'POST', body });
  if (stored.status < 200 || stored.status >= 300) throw new Error(`storage answered ${String(stored.status)} to ${o.fileName}`);
  return form.objectKey;
}

/** The three steps of an upload, as the role given: ask for a form, post the bytes to storage, register the file. */
export async function uploadDoc(who: Api, o: { fileName: string; bytes: Buffer; entityType: string; entityId: string }): Promise<Filed> {
  const objectKey = await stageUpload(who, o);
  const made = expectStatus(
    await who.post<{ id: string }>('/api/v1/workflow/documents', { objectKey, entityType: o.entityType, entityId: o.entityId, fileName: o.fileName }),
    201,
    `register ${o.fileName}`,
  );
  return { id: made.id, fileName: o.fileName, objectKey };
}

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The labels of every month of the financial year so far, April to the month of `today` (an IST day), as "Money in and out" zero-fills them. */
export function fyMonthLabels(today: string): string[] {
  const month = Number(today.slice(5, 7));
  const out: string[] = [];
  for (let m = 4; ; m = m === 12 ? 1 : m + 1) {
    out.push(MONTH_LABELS[m - 1] ?? '');
    if (m === month) return out;
  }
}

/** The first day (1 April) of the financial year `today` falls in. */
function fyStart(today: string): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  return `${String(m >= 4 ? y : y - 1)}-04-01`;
}

/** A planted day, kept inside the current financial year whatever day the run starts (1-3 April included). */
export function inFy(day: string): string {
  const start = fyStart(todayIST());
  return day < start ? start : day;
}

/**
 * An export's file name: always `<prefix>-…` and `.csv`; the exact name `<prefix>-<IST day>.csv` is what O-07 calls its
 * Actual, so it is asserted only inside it. `scoped` says the export is of a project or a period, whose name a fix must
 * therefore change; for an export of neither, a fix may leave the name as it is.
 */
export async function expectScopedName(suggested: string, prefix: string, before: string, scoped: boolean): Promise<void> {
  expect(suggested.startsWith(`${prefix}-`), `${suggested} starts with ${prefix}-`).toBe(true);
  expect(suggested.endsWith('.csv'), `${suggested} ends with .csv`).toBe(true);
  await bug('O-07', {
    symptom: async () => {
      expect([`${prefix}-${before}.csv`, `${prefix}-${todayIST()}.csv`], 'the name is the list and the day only').toContain(suggested);
    },
    fixed: async () => {
      if (scoped) expect([`${prefix}-${before}.csv`, `${prefix}-${todayIST()}.csv`], 'the name says what it is of').not.toContain(suggested);
    },
  });
}

/** What "Milestones this week" lists, from the database: planned inside the week, or delayed. */
export async function milestonesOf(tenantSlug: string, weekStart: string, weekEnd: string): Promise<{ total: number; listed: number }> {
  const r = await db.one(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE (m.planned_finish BETWEEN $2::date AND $3::date) OR m.status = 'delayed')::int AS listed
       FROM projects.delivery_milestones m JOIN tenancy.tenants t ON t.id = m.tenant_id WHERE t.slug = $1`,
    [tenantSlug, weekStart, weekEnd],
  );
  return { total: Number(r['total']), listed: Number(r['listed']) };
}

/**
 * The table in a file that may carry other lines around it: from the line that begins with `firstColumn,` to the end,
 * keeping the rows as wide as that header. A blank line (between sections) or a row of another width (a subtotal or a
 * total of a letterheaded document) is not part of the table, and does not end it.
 */
export function tableAt(text: string, firstColumn: string): Csv {
  const lines = text.replace(UTF8_BOM, '').split('\r\n');
  const at = lines.findIndex((l) => l.startsWith(`${firstColumn},`));
  expect(at, `the file has a header line beginning ${firstColumn},`).toBeGreaterThanOrEqual(0);
  const [header = [], ...rest] = parseCsv(lines.slice(at).join('\r\n'));
  const rows = rest.filter((r) => r.length === header.length && r.some((c) => c !== ''));
  return { header, rows, records: rows.map((r) => Object.fromEntries(header.map((name, i) => [name, r[i] ?? '']))) };
}

/** A 26Q quarter key (`2026-27-Q3`) as the two tokens a file name or a letterhead may carry in either order: the year and `q3`. */
export function quarterTokens(quarter: string): [string, string] {
  const m = /^(\d{4}-\d{2})-(Q\d)$/.exec(quarter);
  if (m?.[1] === undefined || m[2] === undefined) throw new Error(`not a quarter key: ${quarter}`);
  return [m[1], m[2].toLowerCase()];
}

/** The labels of the months of the quarter so far (the quarter to date), first month of the quarter to the month of `today`. */
export function quarterMonthLabels(today: string): string[] {
  const month = Number(today.slice(5, 7));
  const first = month >= 10 ? 10 : month >= 7 ? 7 : month >= 4 ? 4 : 1;
  return MONTH_LABELS.slice(first - 1, month);
}

// --------------------------------------------------------------- storage --

/** Whether an object is stored under `key`: a read-only HEAD to MinIO, through the vault module's own `storage.head`. */
export async function objectStored(key: string): Promise<boolean> {
  return (await storage.head(key)) !== null;
}
