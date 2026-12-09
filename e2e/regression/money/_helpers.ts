import { expect, test, type Locator, type Page } from '@playwright/test';
import { api, expectStatus, type Api, type ApiResponse, acceptOrder } from '../support/api';
import { db, orderVersion, sqlFixture, type Row, vendorVersion, companyVersion } from '../support/db';
import { RUN } from '../support/env';

import { bug, isOpen, loggedIds } from '../support/known-bugs';
import { elementHydrated, formHydrated, pageHydrated } from '../support/hydration';
import { financialYear, gstin, isoDate, pan, todayIST, uniqueCode, uniqueName } from '../support/ids';
import { spentSignInBuckets } from '../support/throttle';
import { PROVISION_WAIT_MS, inviteStaff, portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { pastPaymentChain, submittedBeforePayment } from '../support/decisions';

/**
 * Module-local helpers for T-MNY: bills, payments, retention, client billing,
 * TDS and statutory numbering (plan `50-money-documents-reports.md`).
 *
 * Module-wide deviations from the plan, written once:
 *
 * - **Own tenants, not the pool.** The screens read their lookups through capped
 *   windows (vendors, projects and orders at 200) and a list shows 25 rows, so
 *   a pooled tenant that every module run adds to stops showing a new record.
 *   Every spec file here provisions a tenant of its own once per worker
 *   (`ownWorld`), seeded with the plan's FX-CO: the company profile (GSTIN of
 *   state 27, PAN, a synthetic TAN), the provisional catalogue and two
 *   projects, KOR-01 "Koramangala office fit-out" for Nilgiri Tech Pvt Ltd and
 *   KOR-02. Vendors, orders and bills are built per test, named by test ID.
 * - **The clock.** "Today" is `todayIST()` (`support/ids.ts`), the IST business date,
 *   where the plan reads it from the API's ageing `today` (plan lines 30-37). They
 *   are the same day; T-MNY-001 asserts that they agree. A test that crosses
 *   midnight IST would see them differ, and none does.
 * - **Pager text.** The plan writes "1–25 of 55"; the pager prints "Total 55
 *   bills · 25 per page · 1–25" (`ListPager`). Asserted as printed.
 * - **Opening a bill's pane.** A pane opens for the record the address names, read by its id
 *   whether or not the list draws it (CF-MNY-08). A test still opens a bill with its own number
 *   in the search (`billUrl`), which keeps its row on page 1 of a tenant that holds many.
 * - **Who approves an order.** The plan says director; the default purchase
 *   order chain names finance (`approveOrder`), as the other modules' builders
 *   do. Director is entitled only where a stage names it.
 * - **One vendor login for many vendors.** A vendor login may be linked to
 *   several vendors since CF-RG-44 was fixed, so a world has one login linked to
 *   every vendor its tests build; the rows that look at the portal itself
 *   (T-MNY-084) make a login of their own.
 * - **Setup roles.** A bill is acknowledged by finance, a TDS profile is set
 *   by finance, a holding is recorded by finance: each holds `approve_payment`
 *   or an ordinary module grant, so none of the setup depends on a permission
 *   the plan says is missing (RPT-F-7, U-2).
 */

export const PROVISION = PROVISION_WAIT_MS + 180_000;
/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;
/** The page-level "API unreachable" state (`UnreachableState`). */
export const UNREACHABLE = 'We can’t reach Construct-O-Genie right now';
/** A wide window: row controls in priority-3 columns are hidden below 1100 px (CF-RG-35). */
export const WIDE = { width: 1700, height: 1000 } as const;

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

/** `RS(5000)` is ₹5,000.00 as paise. Integers only, so no float ever forms. */
export const RS = (rupees: number): string => String(BigInt(rupees) * 100n);

// ------------------------------------------------------------ the world --

export interface ProjectRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly clientName: string;
}

export interface World {
  readonly tenant: Tenant;
  /** KOR-01 "Koramangala office fit-out", client Nilgiri Tech Pvt Ltd. */
  readonly project: ProjectRef;
  /** KOR-02, a second project of another client. */
  readonly project2: ProjectRef;
  readonly company: { readonly gstin: string; readonly pan: string; readonly tan: string };
  /** The one vendor login of this world, made on first use (see `vendorLoginFor`). */
  login: { email: string; principalId: string } | null;
  /** Serialises first use of the login within one worker. */
  loginMade: Promise<{ email: string; principalId: string }> | null;
}

/** The staff roles every world has. */
export const MONEY_ROLES: readonly Role[] = ['admin', 'proc', 'finance', 'accountant', 'director', 'sales', 'site', 'zero'];

/** `PNER` + 5 digits + `F`, derived from a seed so it is synthetic and stable per tenant. */
export function tanOf(seed: string): string {
  let n = 0;
  for (const ch of seed) n = (n * 31 + ch.charCodeAt(0)) % 100000;
  return `PNER${String(n).padStart(5, '0')}F`;
}

async function moveProject(admin: Api, id: string, code: string, to: string): Promise<void> {
  const path = ['won', 'in_progress'];
  for (const step of path) {
    expectStatus(await admin.post(`/api/v1/projects/${id}/state`, { state: step }), 200, `move ${code} to ${step}`);
    if (step === to) break;
  }
}

export async function seedProject(admin: Api, code: string, name: string, clientName: string): Promise<ProjectRef> {
  const made = expectStatus(await admin.post<{ id: string }>('/api/v1/projects', { code, name, clientName }), 201, `create project ${code}`);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(made.id);
  await moveProject(admin, made.id, code, 'in_progress');
  return { id: made.id, code, name, clientName };
}

/** FX-CO: a tenant with its company profile, the provisional catalogue and two projects. */
export async function buildWorld(label: string, roles: readonly Role[] = MONEY_ROLES): Promise<World> {
  const tenant = await provisionTenant(`money ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
  const admin = api(userOf(tenant, 'admin'));
  const company = { gstin: gstin(`co:${tenant.slug}`, '27'), pan: pan(`co:${tenant.slug}`, 'C'), tan: tanOf(tenant.slug) };
  expectStatus(await admin.put('/api/v1/settings/company', { ...company, expectedVersion: await companyVersion(tenant.id) }), [200, 204], 'set the company profile');
  expectStatus(await admin.post('/api/v1/settings/tax/statutory-values'), [200, 201], 'load the provisional statutory values');
  const project = await seedProject(admin, 'KOR-01', 'Koramangala office fit-out', 'Nilgiri Tech Pvt Ltd');
  const project2 = await seedProject(admin, 'KOR-02', 'Whitefield lab fit-out', 'Sahyadri Labs Pvt Ltd');
  return { tenant, project, project2, company, login: null, loginMade: null };
}

/** A world of this spec's own, built once per worker. */
export function ownWorld(label: string, roles: readonly Role[] = MONEY_ROLES, seed?: (world: World) => Promise<void>): () => Promise<World> {
  let made: Promise<World> | null = null;
  return () => {
    made ??= (async () => {
      const world = await buildWorld(label, roles);
      if (seed !== undefined) await seed(world);
      return world;
    })();
    return made;
  };
}

/** A role's API in a world. */
export function as(w: World, role: Role): Api {
  return api(userOf(w.tenant, role));
}

// -------------------------------------------------------------- vendors --

/** The plan's vendors: V-C company, V-I individual, V-N no TDS section, V-X no PAN, V-T a transporter. */
export type VendorKind = 'C' | 'I' | 'N' | 'X' | 'T';

export interface VendorRef {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly kind: VendorKind;
  readonly pan: string | null;
}

const VENDOR_BASE: Record<VendorKind, string> = {
  C: 'Kaveri Buildcon Pvt Ltd',
  I: 'Ramesh Kumar Mistry',
  N: 'Deccan Roadlines',
  X: 'Shree Ganesh Fabricators',
  T: 'Veerabhadra Freight Carriers',
};

/** Built fresh by each test that pays, named `<name> · <testId> · <run>`. `tag` tells two vendors of one kind apart. */
const vendorsMade = new Map<string, number>();

export async function makeVendor(w: World, kind: VendorKind, testId: string, tag = ''): Promise<VendorRef> {
  // a second vendor of the same kind and tag in one test gets a number of its own, so names and codes stay unique
  const key = `${w.tenant.id}:${testId}:${kind}:${tag}`;
  const n = (vendorsMade.get(key) ?? 0) + 1;
  vendorsMade.set(key, n);
  const suffix = n === 1 ? '' : ` ${String(n)}`;
  const seed = `${testId}:${kind}${tag}${suffix}:${RUN}`;
  const name = uniqueName(`${VENDOR_BASE[kind]}${tag === '' ? '' : ` ${tag}`}${suffix}`, testId);
  const code = uniqueCode('VEN', `${testId}${kind}${tag}${suffix}`, 40);
  const holder = kind === 'I' ? 'P' : kind === 'C' || kind === 'T' ? 'C' : 'F';
  const vendorPan = kind === 'X' ? null : pan(seed, holder);
  const body = { name, code, gstin: gstin(seed, '29', holder), ...(vendorPan === null ? {} : { pan: vendorPan }) };
  const made = expectStatus(await as(w, 'proc').post<{ id: string }>('/api/v1/purchase-orders/vendors', body), 201, `create vendor ${name}`);
  const constitution = kind === 'I' ? 'individual' : kind === 'X' ? 'firm' : kind === 'N' ? null : 'company';
  if (kind !== 'N') {
    await setTdsProfile(w, made.id, { section: '194C', constitution });
  }
  return { id: made.id, name, code, kind, pan: vendorPan };
}

export async function setTdsProfile(
  w: World,
  vendorId: string,
  p: { section: '194C' | '194J' | null; payeeClass?: 'technical' | 'professional'; constitution: 'individual' | 'huf' | 'firm' | 'company' | 'other' | null; panInoperative?: boolean },
): Promise<ApiResponse> {
  const res = await as(w, 'finance').put(`/api/v1/purchase-orders/vendors/${vendorId}/tds-profile`, {
    expectedVersion: await vendorVersion(vendorId),
    tdsSection: p.section,
    tdsPayeeClass: p.payeeClass ?? null,
    panInoperative: p.panInoperative ?? false,
    constitution: p.constitution,
  });
  expectStatus(res, 200, `set the TDS profile of ${vendorId}`);
  return res;
}

// --------------------------------------------------------------- orders --

export interface OrderRef {
  readonly id: string;
  readonly number: string;
  readonly gross: string;
}

/**
 * An approved order: raised by proc, submitted, approved by finance (the chain's
 * stage). One line, no GST, so the gross is exactly `grossPaise` and nothing is
 * computed here. A bill's amount never exceeds it: RPT-F-6 refuses nothing today, but a fix must not break the setup.
 */
export async function makeOrder(
  w: World,
  vendor: VendorRef,
  o: { projectId?: string | null; grossPaise?: string; state?: 'draft' | 'approved' } = {},
): Promise<OrderRef> {
  const proc = as(w, 'proc');
  const projectId = o.projectId === undefined ? w.project.id : o.projectId;
  const line = {
    description: 'Gypsum partition and false ceiling, as per BOQ',
    hsnSac: '9954',
    quantityWhole: 1,
    quantityMillionths: 0,
    unitRate: o.grossPaise ?? RS(500_000),
    gstRate: 0,
  };
  const created = expectStatus(
    await proc.post<{ id: string; number: string; version: number; gross: string }>('/api/v1/purchase-orders', {
      vendorId: vendor.id,
      ...(projectId === null ? {} : { projectId }),
      lines: [line],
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

export interface BillRef {
  readonly id: string;
  readonly billNumber: string;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly vendor: VendorRef;
  readonly claimed: string;
}

/**
 * The world's vendor login, linked to `vendor`. Made on first use and linked to
 * each later vendor: a vendor login may act for every vendor it is linked to.
 */
export async function vendorLoginFor(w: World, vendor: VendorRef): Promise<string> {
  w.loginMade ??= (async () => {
    const made = await portalLogin(w.tenant, 'vendor', vendor.id, `Money vendor ${w.tenant.slug}`);
    w.login = made;
    linked.add(`${w.tenant.id}:${vendor.id}`);
    return made;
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
const linked = new Set<string>();

/** A bill sent by the vendor through the vendor portal, against an order, for exactly `claimedPaise`. */
export async function submitBill(
  w: World,
  vendor: VendorRef,
  order: OrderRef,
  o: { billNumber: string; claimedPaise: string; narrative?: string },
): Promise<BillRef> {
  const login = await vendorLoginFor(w, vendor);
  await acceptOrder(login, order.id);
  const made = expectStatus(
    await api(login).post<{ id: string; billNumber: string }>('/api/v1/portal/vendor/bills', {
      purchaseOrderId: order.id,
      billNumber: o.billNumber,
      amountClaimed: o.claimedPaise,
      narrative: o.narrative ?? 'Running bill',
    }),
    201,
    `submit bill ${o.billNumber}`,
  );
  return { id: made.id, billNumber: made.billNumber, orderId: order.id, orderNumber: order.number, vendor, claimed: o.claimedPaise };
}

export async function acknowledgeBill(w: World, bill: BillRef, taxablePaise: string, gstPaise: string, dueOn: string, o: { readonly held?: boolean } = {}): Promise<void> {
  expectStatus(
    await as(w, 'finance').post(`/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: taxablePaise, gstAmount: gstPaise, dueOn }),
    200,
    `acknowledge ${bill.billNumber}`,
  );
  // past "Payment approval" unless the row is about being held for it (J-12)
  if (o.held !== true) await pastPaymentChain(bill.id);
}

export interface BillSpec {
  /** Acknowledged, and left for "Payment approval" rather than taken past it. */
  readonly held?: boolean;
  readonly kind: VendorKind;
  /** The bill's taxable value and GST in paise; their sum is the claim. */
  readonly taxable: string;
  readonly gst: string;
  /** Leave the bill only submitted. */
  readonly submittedOnly?: boolean;
  readonly tag?: string;
  /** The order's gross; default ₹5,00,000.00. */
  readonly orderGross?: string;
  readonly dueOn?: string;
  /** A vendor and order to reuse (several bills of one vendor). */
  readonly vendor?: VendorRef;
  readonly order?: OrderRef;
  readonly number?: string;
  readonly projectId?: string | null;
}

/** Sum two paise strings. Integers only (BigInt), so no float forms; this is test arithmetic on fixtures, never a product figure. */
export function addPaise(a: string, b: string): string {
  return String(BigInt(a) + BigInt(b));
}

let billSeq = 0;
/**
 * FX-BILL: a vendor of the kind, an approved order on KOR-01, the vendor's bill
 * `KB/<testId>/<n>`, and (unless `submittedOnly`) the acknowledgement by finance.
 */
export async function fxBill(w: World, testId: string, s: BillSpec): Promise<BillRef> {
  const vendor = s.vendor ?? (await makeVendor(w, s.kind, testId, s.tag ?? ''));
  const order = s.order ?? (await makeOrder(w, vendor, { projectId: s.projectId === undefined ? w.project.id : s.projectId, ...(s.orderGross === undefined ? {} : { grossPaise: s.orderGross }) }));
  billSeq += 1;
  const number = s.number ?? `KB/${testId}/${String(billSeq)}`;
  const bill = await submitBill(w, vendor, order, { billNumber: number, claimedPaise: addPaise(s.taxable, s.gst) });
  if (s.submittedOnly !== true) await acknowledgeBill(w, bill, s.taxable, s.gst, s.dueOn ?? isoDate(15), { held: s.held === true });
  return bill;
}

export async function payBillApi(w: World, billId: string, paidOn: string, reference = `UTR ${RUN.slice(-8)}`, who: Role = 'finance', key?: string): Promise<ApiResponse<Record<string, unknown>>> {
  await submittedBeforePayment(billId, paidOn);
  return as(w, who).post<Record<string, unknown>>(`/api/v1/money/bills/${billId}/pay`, { paidOn, reference }, key === undefined ? {} : { idempotencyKey: key });
}

/** A payment through the API that must succeed; returns the voucher. */
export async function payOk(w: World, billId: string, paidOn: string, reference?: string): Promise<{ id: string; number: string } & Record<string, unknown>> {
  const res = await payBillApi(w, billId, paidOn, reference);
  expectStatus(res, 201, `pay ${billId}`);
  return res.body as { id: string; number: string } & Record<string, unknown>;
}

// ------------------------------------------------------ retention, invoices --

export async function recordHolding(w: World, orderId: string, rateBp: number): Promise<{ id: string }> {
  return expectStatus(await as(w, 'finance').post<{ id: string }>('/api/v1/purchase-orders/retention', { purchaseOrderId: orderId, retentionRateBp: rateBp }), 201, 'record the holding');
}

export interface InvoiceInput {
  readonly projectId?: string;
  readonly taxable: string;
  readonly state?: string;
  readonly invoiceDate?: string;
  readonly expectedOn?: string;
  readonly certifiedOn?: string | null;
  readonly clientGstin?: string | null;
  readonly description?: string;
  /** The recipient's address the invoice is issued with (O-03); left out when undefined. */
  readonly clientAddress?: string;
}

export interface InvoiceRef {
  readonly id: string;
  readonly number: string;
  readonly total: string;
}

export function invoiceBody(w: World, i: InvoiceInput): Record<string, unknown> {
  const date = i.invoiceDate ?? todayIST();
  return {
    projectId: i.projectId ?? w.project.id,
    invoiceDate: date,
    expectedOn: i.expectedOn ?? isoDate(30, date),
    certifiedOn: i.certifiedOn === undefined ? null : i.certifiedOn,
    description: i.description ?? 'RA bill 1 — false ceiling and partitions',
    taxableAmount: i.taxable,
    placeOfSupply: i.state ?? '27',
    clientGstin: i.clientGstin === undefined ? null : i.clientGstin,
    ...(i.clientAddress === undefined ? {} : { clientAddress: i.clientAddress }),
  };
}

/** FX-INV: an invoice raised by finance through the API. */
export async function raiseInvoiceApi(w: World, i: InvoiceInput): Promise<InvoiceRef> {
  const res = await as(w, 'finance').post<{ id: string; number: string; total: string }>('/api/v1/money/client-invoices', invoiceBody(w, i));
  expectStatus(res, 201, 'raise the invoice');
  return { id: res.body.id, number: res.body.number, total: res.body.total };
}

export async function receiptApi(w: World, invoiceId: string, amountPaise: string, receivedOn = todayIST(), reference = 'UTR HDFC0004455667'): Promise<void> {
  expectStatus(await as(w, 'finance').post(`/api/v1/money/client-invoices/${invoiceId}/receipts`, { receivedOn, amount: amountPaise, reference }), 201, 'record the receipt');
}

// ---------------------------------------------------------- DB read-backs --

export interface PaymentRow {
  readonly id: string;
  readonly number: string;
  readonly kind: string;
  readonly gross: string;
  readonly taxable: string;
  readonly gst: string;
  readonly section: string | null;
  readonly payeeClass: string | null;
  readonly rateBp: number | null;
  readonly base: string;
  readonly tds: string;
  readonly reason: string;
  readonly retention: string;
  readonly net: string;
  readonly provisional: boolean;
  readonly reference: string;
  readonly paidOn: string;
  readonly payeePan: string | null;
}

const PAYMENT_SQL = `SELECT id, number, kind, gross_amount::text AS gross, taxable_amount::text AS taxable, gst_amount::text AS gst,
  tds_section, tds_payee_class, tds_rate_bp, tds_base::text AS base, tds_amount::text AS tds, tds_reason,
  retention_withheld::text AS retention, net_paid::text AS net, provisional, reference, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, payee_pan
  FROM finance.vendor_payments`;

function toPayment(r: Row): PaymentRow {
  return {
    id: String(r['id']),
    number: String(r['number']),
    kind: String(r['kind']),
    gross: String(r['gross']),
    taxable: String(r['taxable']),
    gst: String(r['gst']),
    section: r['tds_section'] === null ? null : String(r['tds_section']),
    payeeClass: r['tds_payee_class'] === null ? null : String(r['tds_payee_class']),
    rateBp: r['tds_rate_bp'] === null ? null : Number(r['tds_rate_bp']),
    base: String(r['base']),
    tds: String(r['tds']),
    reason: String(r['tds_reason']),
    retention: String(r['retention']),
    net: String(r['net']),
    provisional: r['provisional'] === true,
    reference: String(r['reference']),
    paidOn: String(r['paid_on']),
    payeePan: r['payee_pan'] === null ? null : String(r['payee_pan']),
  };
}

/** The payment of a bill, in this tenant, or null. */
export async function paymentOfBill(w: World, billId: string): Promise<PaymentRow | null> {
  const row = await db.maybe(`${PAYMENT_SQL} WHERE tenant_id = $1 AND bill_id = $2`, [w.tenant.id, billId]);
  return row === undefined ? null : toPayment(row);
}

export async function paymentById(w: World, id: string): Promise<PaymentRow> {
  return toPayment(await db.one(`${PAYMENT_SQL} WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, id]));
}

/** Every payment row of the tenant for a purchase order. */
export async function paymentsOfOrder(w: World, orderId: string): Promise<PaymentRow[]> {
  return (await db.many(`${PAYMENT_SQL} WHERE tenant_id = $1 AND purchase_order_id = $2 ORDER BY number`, [w.tenant.id, orderId])).map(toPayment);
}

export async function paymentCount(w: World): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM finance.vendor_payments WHERE tenant_id = $1`, [w.tenant.id]));
}

export interface BillRow {
  readonly state: string;
  readonly version: number;
  readonly taxable: string | null;
  readonly gst: string | null;
  readonly dueOn: string | null;
  readonly acknowledgedBy: string | null;
  readonly acknowledgedAt: string | null;
  readonly paidOn: string | null;
  readonly paymentId: string | null;
}

export async function billRow(w: World, billId: string): Promise<BillRow> {
  const r = await db.one(
    `SELECT state, version, taxable_amount::text AS taxable, gst_amount::text AS gst, to_char(due_on, 'YYYY-MM-DD') AS due_on,
            acknowledged_by::text AS acknowledged_by, acknowledged_at::text AS acknowledged_at, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, payment_id::text AS payment_id
       FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`,
    [w.tenant.id, billId],
  );
  const s = (v: unknown): string | null => (v === null ? null : String(v));
  return {
    state: String(r['state']),
    version: Number(r['version']),
    taxable: s(r['taxable']),
    gst: s(r['gst']),
    dueOn: s(r['due_on']),
    acknowledgedBy: s(r['acknowledged_by']),
    acknowledgedAt: s(r['acknowledged_at']),
    paidOn: s(r['paid_on']),
    paymentId: s(r['payment_id']),
  };
}

export async function principalId(w: World, email: string): Promise<string> {
  return String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [w.tenant.id, email]));
}

export interface SeriesRow {
  readonly last: number;
  readonly fy: string | null;
}

/** The counter of a statutory series in this tenant (`last_number`, `series_fy`); zero before first use. */
export async function seriesRow(w: World, moduleType: 'payment_voucher' | 'tax_invoice'): Promise<SeriesRow> {
  const r = await db.maybe(`SELECT last_number::text AS last, series_fy FROM procurement.number_series WHERE tenant_id = $1 AND module_type = $2`, [w.tenant.id, moduleType]);
  return r === undefined ? { last: 0, fy: null } : { last: Number(r['last']), fy: r['series_fy'] === null ? null : String(r['series_fy']) };
}

/**
 * NEXT: `<prefix>/<FY>/<that year's counter + 1, four digits>`, or `…/0001` in a year
 * the series has not issued in (the default PV and INV series: year in the number, a
 * counter for each year).
 */
export async function nextNumber(w: World, moduleType: 'payment_voucher' | 'tax_invoice', onDate = todayIST()): Promise<string> {
  const fy = financialYear(onDate);
  const s = await seriesRow(w, moduleType);
  const prefix = moduleType === 'payment_voucher' ? 'PV' : 'INV';
  // the year's own counter (0128); before its first use, the series itself if that is the year it last issued in
  const counter = await db.maybe(
    `SELECT last_number::text AS last FROM procurement.number_series_counters WHERE tenant_id = $1 AND module_type = $2 AND fy_start = $3`,
    [w.tenant.id, moduleType, Number(fy.slice(0, 4))],
  );
  const n = counter !== undefined ? Number(counter['last']) + 1 : s.fy === fy ? s.last + 1 : 1;
  return `${prefix}/${fy}/${String(n).padStart(4, '0')}`;
}

export interface InvoiceRow {
  readonly id: string;
  readonly number: string;
  readonly taxable: string;
  readonly gstRateBp: number;
  readonly cgst: string;
  readonly sgst: string;
  readonly igst: string;
  readonly roundOff: string;
  readonly total: string;
  readonly supplyType: string;
  readonly clientGstin: string | null;
  readonly provisional: boolean;
  readonly state: string;
  readonly cancelReason: string | null;
  readonly cancelledBy: string | null;
  readonly invoiceDate: string;
  readonly projectId: string;
}

const INVOICE_SQL = `SELECT id, number, taxable::text AS taxable, gst_rate_bp, cgst::text AS cgst, sgst::text AS sgst, igst::text AS igst,
  round_off::text AS round_off, total::text AS total, supply_type, client_gstin, provisional, state, cancel_reason, cancelled_by::text AS cancelled_by,
  to_char(invoice_date, 'YYYY-MM-DD') AS invoice_date, project_id::text AS project_id FROM finance.client_invoices`;

function toInvoice(r: Row): InvoiceRow {
  return {
    id: String(r['id']),
    number: String(r['number']),
    taxable: String(r['taxable']),
    gstRateBp: Number(r['gst_rate_bp']),
    cgst: String(r['cgst']),
    sgst: String(r['sgst']),
    igst: String(r['igst']),
    roundOff: String(r['round_off']),
    total: String(r['total']),
    supplyType: String(r['supply_type']),
    clientGstin: r['client_gstin'] === null ? null : String(r['client_gstin']),
    provisional: r['provisional'] === true,
    state: String(r['state']),
    cancelReason: r['cancel_reason'] === null ? null : String(r['cancel_reason']),
    cancelledBy: r['cancelled_by'] === null ? null : String(r['cancelled_by']),
    invoiceDate: String(r['invoice_date']),
    projectId: String(r['project_id']),
  };
}

export async function invoiceById(w: World, id: string): Promise<InvoiceRow> {
  return toInvoice(await db.one(`${INVOICE_SQL} WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, id]));
}

export async function invoiceCount(w: World): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM finance.client_invoices WHERE tenant_id = $1`, [w.tenant.id]));
}

export async function receiptRows(w: World, invoiceId: string): Promise<Array<{ amount: string; receivedOn: string; reference: string }>> {
  return (
    await db.many(`SELECT amount::text AS amount, to_char(received_on, 'YYYY-MM-DD') AS received_on, reference FROM finance.client_receipts WHERE tenant_id = $1 AND invoice_id = $2 ORDER BY created_at`, [w.tenant.id, invoiceId])
  ).map((r) => ({ amount: String(r['amount']), receivedOn: String(r['received_on']), reference: String(r['reference']) }));
}

export async function holdingRows(w: World, orderId: string): Promise<Array<{ id: string; vendorId: string; rateBp: number; stage: string }>> {
  return (
    await db.many(`SELECT id::text AS id, vendor_id::text AS vendor_id, retention_rate_bp, stage FROM procurement.retention_holdings WHERE tenant_id = $1 AND purchase_order_id = $2`, [w.tenant.id, orderId])
  ).map((r) => ({ id: String(r['id']), vendorId: String(r['vendor_id']), rateBp: Number(r['retention_rate_bp']), stage: String(r['stage']) }));
}

export async function tallyRowsFor(w: World, voucherNumber: string): Promise<Array<{ status: string; attempts: number; xml: string }>> {
  return (
    await db.many(`SELECT status, attempts, xml FROM finance.tally_vouchers WHERE tenant_id = $1 AND (xml LIKE '%' || $2 || '%' OR remote_id LIKE '%' || $2 || '%')`, [w.tenant.id, voucherNumber])
  ).map((r) => ({ status: String(r['status']), attempts: Number(r['attempts']), xml: String(r['xml']) }));
}

// ------------------------------------------------------------------ dates --

/** L: 31 March, the last day of the financial year `today` is in. */
export function yearEnd(today = todayIST()): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  return `${String(m >= 4 ? y + 1 : y)}-03-31`;
}

/** The 31 March `today`'s financial year began after: the last day of the year before it. */
export function lastYearEnd(today = todayIST()): string {
  const [y, m] = today.split('-').map(Number) as [number, number];
  return `${String(m >= 4 ? y : y - 1)}-03-31`;
}

/**
 * The provisional rates in force a year earlier. The catalogue begins with this financial year, so a taxed document dated in
 * the last one is rightly refused for having no rate. A row about the year's edge rather than its rates needs one in force.
 */
export async function ratesInForceLastYear(tenantId: string): Promise<void> {
  await sqlFixture(
    'a rate recorded in Settings has no end date, so one for last year would overlap the catalogue (BACKLOG 18): this row is about the year edge, not its rates',
    tenantId,
    `UPDATE finance.tax_rates SET effective_from = effective_from - interval '1 year' WHERE tenant_id = $1`,
  );
}

/**
 * The day before the provisional catalogue begins, and who refuses it. Until 1 April 2027 it is inside the window a document can
 * be dated in, so the catalogue refuses it for having no rate. From then it is before the window (RPT-D-5, CA-24), and the
 * date's own refusal comes first. Either way nothing is taken; the row holds on any day it runs.
 */
export const BEFORE_CATALOGUE = '2026-03-31';
export function refusedBeforeCatalogue(noRate: string, what = 'A payment'): string {
  return todayIST() < '2027-04-01' ? noRate : `${what} cannot be dated ${BEFORE_CATALOGUE}: that is before`;
}

/** N: 1 April, the first day of the financial year after `today`'s. */
export function nextYearStart(today = todayIST()): string {
  return isoDate(1, yearEnd(today));
}

/** `YYYY-MM` of a date. */
export const monthOf = (day: string): string => day.slice(0, 7);

/** The quarter key the 26Q API names (`2026-27-Q3`) for a month (`2026-10`). */
export function quarterOf(period: string): string {
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const fyStart = month >= 4 ? year : year - 1;
  const q = month >= 4 && month <= 6 ? 1 : month >= 7 && month <= 9 ? 2 : month >= 10 ? 3 : 4;
  return `${String(fyStart)}-${String((fyStart + 1) % 100).padStart(2, '0')}-Q${String(q)}`;
}

// -------------------------------------------------------------- the pages --

/** Go to a path and wait for the frame to be interactive. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await pageHydrated(page);
}

export const pane = (page: Page): Locator => page.locator('main aside.pane');

/** A bill's address: the whole list narrowed to its own number, so it is on page 1, with its pane open. */
export function billUrl(bill: BillRef, view = 'all'): string {
  return `/money/bills?view=${view}&q=${encodeURIComponent(bill.billNumber)}&bill=${bill.id}`;
}

export function invoiceUrl(invoice: InvoiceRef, extra = ''): string {
  return `/money/client-billing?q=${encodeURIComponent(invoice.number)}&invoice=${invoice.id}${extra}`;
}

/** Open a form's own submit button once the form is React's. */
export async function ready(scope: Locator, name: string): Promise<Locator> {
  const button = scope.getByRole('button', { name, exact: true });
  await expect(button).toBeVisible();
  await formHydrated(button);
  return button;
}

/** Strip `required` from a control (only after its form is hydrated). */
export async function stripRequired(control: Locator): Promise<void> {
  await control.evaluate((el) => {
    el.removeAttribute('required');
  });
}

/** The refusal a form shows (`Notice tone="bad"`). */
export const refusalOf = (scope: Locator): Locator => scope.getByRole('alert');

/** The confirmation a form shows. */
export const confirmationOf = (scope: Locator): Locator => scope.locator('.notice[role="note"]:not(.warn):not(.bad):not(.info)');

/** Next's error page: the server action threw (the contract client validates before sending; `client.ts:152`). */
export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
}

/** Wait until a submitted form has answered: a notice in it, or Next's error page. */
export async function waitAnswered(page: Page, scope: Locator): Promise<void> {
  await expect(scope.locator('.notice').or(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).first()).toBeVisible();
}

/** The `dd` after a `dt` of a pane's fact list. */
export function fact(scope: Locator, label: string): Locator {
  return scope.locator('dl.kv dt', { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }).locator('xpath=following-sibling::dd[1]');
}

export const pagerLine = async (page: Page): Promise<string> => ((await page.locator('main .pager .count').innerText()).replace(/\s+/g, ' ').trim());

/** The list's table (a locator): its `tbody tr` are the rows, `a.row-id` the identity link of each. */
export function listTable(page: Page): Locator {
  return page.locator('main table.lv-t');
}

/** Choose a toolbar filter's option and apply (the filters are `details` popovers in one GET form). */
export async function applyFilter(page: Page, label: string, option: { value: string } | { label: string }): Promise<void> {
  await page.locator('main .lv-q details.fwrap > summary', { hasText: new RegExp(`^\\s*${label}:`) }).click();
  const dialog = page.getByRole('dialog', { name: label, exact: true });
  await dialog.locator('select').selectOption(option);
  await dialog.getByRole('button', { name: 'Apply' }).click();
}

export async function searchFor(page: Page, text: string): Promise<void> {
  const box = page.locator('main .lv-q input[type="search"]');
  await box.fill(text);
  await box.press('Enter');
}

/**
 * `expectNotThrottled` for a test with no page (brief rule 15): the API peeks
 * the sign-in buckets on every credentialed request, so a spent bucket can turn
 * an answer into a refusal that reads like a fix.
 */
export async function expectApiNotThrottled(): Promise<void> {
  const spent = await spentSignInBuckets();
  expect(spent, `a sign-in address bucket is spent this window (a stack-last lockout?); rerun after ${spent.map((b) => b.windowEnds).sort().at(-1) ?? 'it ends'}`).toEqual([]);
}

/** Count the server-action POSTs a page sends from now. */
export function countPosts(page: Page): () => number {
  let n = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST') n += 1;
  });
  return () => n;
}


// ------------------------------------------------------------- the Pay form --

/** Open a bill's pane and return it once its Pay form is React's. */
export async function openPayPane(page: Page, bill: BillRef): Promise<Locator> {
  await open(page, billUrl(bill));
  const p = pane(page);
  await expect(p).toBeVisible();
  await ready(p, 'Pay this bill');
  return p;
}

export async function fillPay(p: Locator, paidOn: string, reference?: string): Promise<void> {
  await p.locator('input[name="paidOn"]').fill(paidOn);
  if (reference !== undefined) await p.locator('input[name="reference"]').fill(reference);
}

/** Pay through the form and wait for the voucher (a redirect to `?payment=`), returning its id. */
export async function payViaUi(page: Page, bill: BillRef, paidOn: string, reference?: string): Promise<string> {
  await submittedBeforePayment(bill.id, paidOn);
  const p = await openPayPane(page, bill);
  await fillPay(p, paidOn, reference);
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
  return new URL(page.url()).searchParams.get('payment') ?? '';
}

/** Pay through the form and wait for its refusal; returns the refusal's locator. */
export async function payRefused(page: Page, bill: BillRef, paidOn: string, reference?: string): Promise<Locator> {
  const p = await openPayPane(page, bill);
  await fillPay(p, paidOn, reference);
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  const alert = refusalOf(p);
  await expect(alert).toBeVisible();
  return alert;
}

/** A world for one test that breaks its tenant (a payment dated into next year), with the provisioning wait added to the test's time. */
export async function freshWorld(testInfo: { timeout: number; setTimeout: (ms: number) => void }, label: string, roles: readonly Role[] = ['admin', 'proc', 'finance']): Promise<World> {
  testInfo.setTimeout(testInfo.timeout + PROVISION + 120_000);
  return buildWorld(label, roles);
}

// ------------------------------------------------------ the Acknowledge form --

/** Open a submitted bill's pane and return it once its Acknowledge form is React's. */
export async function openAckPane(page: Page, bill: BillRef, view = 'all'): Promise<Locator> {
  await open(page, billUrl(bill, view));
  const p = pane(page);
  await expect(p).toBeVisible();
  await ready(p, 'Acknowledge the bill');
  return p;
}

export async function fillAck(p: Locator, taxable: string, gst: string, dueOn: string): Promise<void> {
  await p.locator('input[name="taxableAmount"]').fill(taxable);
  await p.locator('input[name="gstAmount"]').fill(gst);
  await p.locator('input[name="dueOn"]').fill(dueOn);
}

export const ackButton = (p: Locator): Locator => p.getByRole('button', { name: 'Acknowledge the bill', exact: true });

// ------------------------------------------------- transporter declarations --

function syntheticPdf(title: string): Buffer {
  const text = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\n% ${title}\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

/** A document stored through the presigned upload and registered against a vendor, by the accountant (who holds `upload_document`). */
export async function uploadVendorDocument(w: World, vendorId: string, fileName: string): Promise<{ id: string }> {
  const accountant = as(w, 'accountant');
  const bytes = syntheticPdf(fileName);
  const form = expectStatus(
    await accountant.post<{ objectKey: string; url: string; fields: Record<string, string> }>('/api/v1/workflow/documents/uploads', { fileName, contentType: 'application/pdf', sizeBytes: bytes.length }),
    [200, 201],
    'start the upload',
  );
  const body = new FormData();
  for (const [k, v] of Object.entries(form.fields)) body.append(k, v);
  body.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), fileName);
  const stored = await fetch(form.url, { method: 'POST', body });
  if (!stored.ok) throw new Error(`storage refused the upload: ${String(stored.status)}`);
  return expectStatus(
    await accountant.post<{ id: string }>('/api/v1/workflow/documents', { objectKey: form.objectKey, entityType: 'vendor', entityId: vendorId, fileName }),
    [200, 201],
    'register the document',
  );
}

/** A confirmed 194C(6) goods-carriage declaration for the current financial year, declared yesterday. */
export async function declareTransporter(w: World, vendor: VendorRef): Promise<void> {
  const evidence = await uploadVendorDocument(w, vendor.id, `Declaration ${vendor.code}.pdf`);
  expectStatus(
    await as(w, 'accountant').post(`/api/v1/purchase-orders/vendors/${vendor.id}/transporter-declarations`, {
      financialYear: financialYear(todayIST()),
      declaredOn: isoDate(-1),
      goodsCarriageConfirmed: true,
      evidenceDocumentId: evidence.id,
    }),
    [200, 201],
    'record the transporter declaration',
  );
}

/** A voucher's address, narrowed to its vendor so it is on page 1. */
export const voucherUrl = (vendorId: string, paymentId: string): string => `/money/payments?vendor=${vendorId}&payment=${paymentId}`;

// ------------------------------------------------------------ the figures --

/**
 * A paise string as the product prints it: `5900000` → `₹59,000.00`, in Indian
 * grouping (lakh, crore). Digit grouping on a string; no number is formed.
 */
export function inr(paise: string): string {
  const negative = paise.startsWith('-');
  const digits = (negative ? paise.slice(1) : paise).padStart(3, '0');
  const rupees = digits.slice(0, -2);
  const last3 = rupees.slice(-3);
  const rest = rupees.slice(0, -3);
  const grouped = rest === '' ? last3 : `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${last3}`;
  return `${negative ? '-' : ''}₹${grouped}.${digits.slice(-2)}`;
}

/** A stat tile by its label. */
export const statOf = (page: Page, label: string): Locator => page.locator('.stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });

/** An owe card by its title: `.fig` is its total. */
export const oweCard = (page: Page, title: string): Locator => page.locator('main .card').filter({ has: page.getByText(title, { exact: true }) }).first();

// --------------------------------------------- a person of one's own, views --

/**
 * A second login with one role, invited and redeemed the way a customer does it.
 * Saved views and column choices are per person, so a test that writes them uses
 * its own person, never the shared finance login.
 */
export async function extraStaff(w: World, role: Role, tag: string): Promise<string> {
  const email = `${role}.${tag.toLowerCase().replace(/[^a-z0-9]+/g, '.')}.${w.tenant.slug}@regress.example`;
  const existing = await db.maybe(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [w.tenant.id, email]);
  if (existing !== undefined) return email;
  return inviteStaff(as(w, 'admin'), email, role === 'zero' ? [] : [role], `${role} ${tag}`);
}

export const viewsMenu = (page: Page): Locator => page.locator('main header.pgh [role="listbox"][aria-label="Views"]');
export const listTitle = (page: Page): Locator => page.locator('main header.pgh h1.pt');
export const viewsOpener = (page: Page): Locator => page.locator('main header.pgh details.views-wrap > summary.view-switch');

export async function openViewsMenu(page: Page): Promise<void> {
  const wrap = page.locator('main header.pgh details.views-wrap');
  if ((await wrap.getAttribute('open')) === null) await viewsOpener(page).click();
  await expect(viewsMenu(page)).toBeVisible();
}

/** Save what the address now shows as a view, from the title menu's "New view". */
export async function saveCurrentAsView(page: Page, name: string): Promise<void> {
  await openViewsMenu(page);
  const details = viewsMenu(page).locator('details.views-new');
  if ((await details.getAttribute('open')) === null) await details.locator('> summary').click();
  const form = viewsMenu(page).locator('form.views-form');
  await expect(form).toBeVisible();
  await elementHydrated(form);
  await form.locator('input[name="name"]').fill(name);
  await form.getByRole('button', { name: 'Save the view' }).click();
}

export const columnsWrap = (page: Page): Locator => page.locator('main details.colwrap');

export async function openColumns(page: Page): Promise<Locator> {
  const wrap = columnsWrap(page);
  if ((await wrap.getAttribute('open')) === null) await wrap.locator('> summary').click();
  const pop = wrap.getByRole('dialog', { name: 'Columns' });
  await expect(pop).toBeVisible();
  return pop;
}

/** The headers of the list table, as drawn. */
export const headers = (page: Page): Locator => page.locator('main table.lv-t thead th:not(.check)');

/** Preferences as the API holds them for one login. */
export async function columnsOf(email: string, list: string): Promise<unknown> {
  const prefs = expectStatus(await api(email).get<{ columns: Record<string, string[]> }>('/api/v1/shell/preferences'), 200, 'read the preferences');
  return prefs.columns[list];
}

// ------------------------------------------------------------ retention forms --

/** The Record-a-holding form, hydrated. */
export async function openRecordForm(page: Page): Promise<Locator> {
  await open(page, '/retention?new=1');
  const form = page.locator('#record form');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: 'Record holding' }));
  return form;
}

export async function chooseOrder(form: Locator, order: OrderRef, vendor: VendorRef): Promise<void> {
  await form.locator('select[name="purchaseOrderId"]').selectOption({ label: `${order.number} — ${vendor.name}` });
}

/** A holding's pane, opened by address, once its Release form (if any) is React's. */
export async function openHolding(page: Page, holdingId: string): Promise<Locator> {
  await open(page, `/retention?holding=${holdingId}`);
  const p = pane(page);
  await expect(p).toBeVisible();
  return p;
}

export async function releaseForm(page: Page, holdingId: string): Promise<Locator> {
  const p = await openHolding(page, holdingId);
  await ready(p, 'Release retention');
  return p;
}

/** The Tally voucher rows of the tenant (all), for "no new row". */
export async function tallyCount(w: World): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM finance.tally_vouchers WHERE tenant_id = $1`, [w.tenant.id]));
}

export async function holdingCount(w: World): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.retention_holdings WHERE tenant_id = $1`, [w.tenant.id]));
}

export async function releaseApi(w: World, holdingId: string, releasedOn: string, reference = 'NEFT N2026RET01', who: Role = 'finance'): Promise<ApiResponse<Record<string, unknown>>> {
  return as(w, who).post<Record<string, unknown>>(`/api/v1/money/retention/${holdingId}/release`, { releasedOn, reference });
}

// ------------------------------------------------------- the Raise-invoice form --

/** The Raise-an-invoice form (firm level or a project's twin), hydrated. */
export async function openRaiseForm(page: Page, base = '/money/client-billing'): Promise<Locator> {
  await open(page, `${base}?new=1`);
  const form = page.locator('#raise form');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: 'Raise the invoice' }));
  return form;
}

export interface RaiseFields {
  readonly project?: string | undefined;
  readonly taxable?: string;
  readonly state?: string;
  readonly dated?: string;
  readonly expected?: string;
  readonly certified?: string;
  readonly gstin?: string;
  readonly description?: string;
  /** The recipient's address the invoice is issued with (O-03). */
  readonly address?: string;
}

export const KOR01_LABEL = 'KOR-01 — Nilgiri Tech Pvt Ltd';

export async function fillRaise(form: Locator, f: RaiseFields): Promise<void> {
  if (f.project !== undefined) await form.locator('select[name="projectId"]').selectOption({ label: f.project });
  if (f.taxable !== undefined) await form.locator('input[name="taxableAmount"]').fill(f.taxable);
  if (f.state !== undefined) await form.locator('input[name="placeOfSupply"]').fill(f.state);
  if (f.dated !== undefined) await form.locator('input[name="invoiceDate"]').fill(f.dated);
  if (f.expected !== undefined) await form.locator('input[name="expectedOn"]').fill(f.expected);
  if (f.certified !== undefined) await form.locator('input[name="certifiedOn"]').fill(f.certified);
  if (f.gstin !== undefined) await form.locator('input[name="clientGstin"]').fill(f.gstin);
  if (f.description !== undefined) await form.locator('textarea[name="description"]').fill(f.description);
  if (f.address !== undefined) await form.locator('textarea[name="clientAddress"]').fill(f.address);
}

export const raiseButton = (form: Locator): Locator => form.getByRole('button', { name: 'Raise the invoice', exact: true });

/** A complete valid set of fields for the plan's W6 invoice (taxable ₹10,000.50, within the state). */
export function w6Fields(w: World, over: RaiseFields = {}): RaiseFields {
  const date = todayIST();
  return {
    project: KOR01_LABEL,
    taxable: '10,000.50',
    state: '27',
    dated: date,
    expected: isoDate(30, date),
    certified: isoDate(-2, date),
    gstin: gstin(`client:${w.tenant.slug}`, '27').toLowerCase(),
    description: 'RA bill 1 — false ceiling and partitions',
    ...over,
  };
}

/** Raise through the form; waits for the redirect to the new invoice and returns its id. */
export async function raiseViaUi(page: Page, w: World, over: RaiseFields = {}, base = '/money/client-billing'): Promise<string> {
  const form = await openRaiseForm(page, base);
  await fillRaise(form, w6Fields(w, over));
  await raiseButton(form).click();
  await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
  return new URL(page.url()).searchParams.get('invoice') ?? '';
}

/** The tax-invoice counter. */
export const invoiceSeries = (w: World): Promise<SeriesRow> => seriesRow(w, 'tax_invoice');

/** A project of the test's own (a figure on a client's billing page is the project's whole, so a test that reads one wants its own). */
export async function extraProject(w: World, code: string, name: string, clientName: string): Promise<ProjectRef> {
  return seedProject(as(w, 'admin'), code, name, clientName);
}

// ---------------------------------------------------------- receipt and cancel --

/** An invoice's pane, opened by address with its own number in the search so it is on page 1. */
export async function openInvoice(page: Page, invoice: InvoiceRef, extra = ''): Promise<Locator> {
  await open(page, invoiceUrl(invoice, extra));
  return pane(page);
}

export async function receiptForm(page: Page, invoice: InvoiceRef): Promise<Locator> {
  const p = await openInvoice(page, invoice);
  await ready(p, 'Record a receipt');
  return p;
}

export async function fillReceipt(p: Locator, amount: string, receivedOn: string, reference?: string): Promise<void> {
  await p.locator('input[name="amount"]').fill(amount);
  await p.locator('input[name="receivedOn"]').fill(receivedOn);
  if (reference !== undefined) await p.locator('input[name="reference"]').fill(reference);
}

export const receiptButton = (p: Locator): Locator => p.getByRole('button', { name: 'Record a receipt', exact: true });
export const cancelButton = (p: Locator): Locator => p.getByRole('button', { name: 'Cancel this invoice', exact: true });

/**
 * CF-RG-49: a refused input crashes the money forms. The contract client
 * validates the body before sending it (`packages/contracts/src/api/client.ts:152`),
 * so the server action throws and Next's error page replaces the page. Fixed: a
 * refusal beside the form naming the field, with the input kept.
 */
export async function refusedInput(page: Page, scope: Locator, refusal: string, kept: () => Promise<void>): Promise<void> {
  await bug('CF-RG-49', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(scope)).toContainText(refusal);
      await kept();
    },
  });
}

/** The list card of a money screen (the screen a role either reaches or does not). */
export const listCard = (page: Page): Locator => page.locator('main section.card.lv-list');

/** Whether `role` reaches a module, read from its entitlements: the screen is drawn for it, or "Not here" (N-01). */
export async function reachesModule(w: World, role: Role, module: string): Promise<boolean> {
  const res = await as(w, role).get<{ modules: string[] }>('/api/v1/identity/me/entitlements');
  expect(res.status, `entitlements of ${role}`).toBe(200);
  return res.body.modules.includes(module);
}

/**
 * CF-RG-50: money forms are drawn for roles whose server refuses them. Asserted per ID, so every combination of
 * open and closed asserts the right thing:
 * - N-01: a role whose grants do not reach the screen's module (`screen.reaches`, from its entitlements: sales holds
 *   Client billing by default, and not Payments) saw the screen while N-01 was open; once closed, it does not;
 * - CF-RG-50: while open and the screen is reachable, the control is drawn; once closed, it is not. A screen that is
 *   closed to the role draws no control at all.
 * The API half of each row stays a plain assertion.
 */
export async function formDrawnForRole(control: Locator, who: string, screen?: { card: Locator; reaches: boolean }): Promise<void> {
  const gated = screen !== undefined && !screen.reaches;
  if (gated) {
    await bug('N-01', {
      symptom: async () => {
        await expect(screen.card, who).toBeVisible();
      },
      fixed: async () => {
        await expect(screen.card, who).toHaveCount(0);
      },
    });
  }
  if (gated && !isOpen('N-01')) {
    await expect(control, who).toHaveCount(0);
    return;
  }
  await bug('CF-RG-50', {
    symptom: async () => {
      await expect(control, who).toHaveCount(1);
    },
    fixed: async () => {
      await expect(control, who).toHaveCount(0);
    },
  });
}

/**
 * A `bug()` for IDs that each, closed alone, remove the symptom (two separate causes of one outcome). The symptom is
 * asserted only while ALL of them are open; as soon as any closes, the fixed outcome is asserted. (`bug()` itself
 * asserts the symptom while ANY is open, which is right for IDs that are two logs of one defect.)
 */
export async function bugAll(ids: readonly string[], outcomes: { symptom: () => Promise<void>; fixed: () => Promise<void> }): Promise<void> {
  const unknown = ids.filter((id) => !isOpen(id) && !loggedIds().has(id));
  if (unknown.length > 0) throw new Error(`bugAll(): ${unknown.join(', ')} is not a logged ID`);
  if (ids.every(isOpen)) {
    await bug(ids, outcomes);
    return;
  }
  test.info().annotations.push({ type: 'bug', description: `${ids.join(',')} (${ids.filter((id) => !isOpen(id)).join(',')} closed)` });
  await outcomes.fixed();
}

/** A bucket's own figure on an owe card (`Current`, `1–30 days`, `31–60 days`, `60+ days`), so swapped buckets fail. */
export const bucketOf = (card: Locator, label: string): Locator =>
  card.locator('dl.owe-split > div').filter({ has: card.page().locator('dt', { hasText: new RegExp(`^${label.replace('+', '\\+')}$`) }) }).locator('dd');

/** The column choice stored for a login (`workflow.person_preferences`), or undefined when it is the default. */
export async function storedColumns(w: World, email: string, list: string): Promise<unknown> {
  const r = await db.maybe(
    `SELECT preferences->'columns'->$3 AS cols FROM workflow.person_preferences WHERE tenant_id = $1 AND principal_id = $2`,
    [w.tenant.id, await principalId(w, email), list],
  );
  return r === undefined ? undefined : (r['cols'] ?? undefined);
}
