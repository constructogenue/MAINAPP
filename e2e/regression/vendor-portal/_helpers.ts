import { randomUUID } from 'node:crypto';
import { expect, type Locator, type Page } from '@playwright/test';
import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import { expectStatus, type Api, type ApiResponse } from '../support/api';
import { db, sqlFixture, vendorVersion, companyVersion } from '../support/db';
import { RUN } from '../support/env';
import { isoDate, gstin, pan, todayIST } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { PROVISION_WAIT_MS, portalLogin, provisionTenant, type Tenant } from '../support/tenants';
import { elementHydrated } from '../support/hydration';
import {
  asApi,
  expectApiNotThrottled,
  makeVendor,
  orderIn,
  ownTenantOnce,
  testAddress,
  userOf,
  type PoRef,
  type VendorRef,
  type WireLine,
} from '../orders/_helpers';
import { tanOf } from '../money/_helpers';
import { pastPaymentChain, submittedBeforePayment } from '../support/decisions';

/**
 * Module-local helpers for T-VP: the vendor portal (`apps/vendor-portal`, port 3002, cookie
 * `__Host-cog_vendor_session`) and `/api/v1/portal/vendor/*`.
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenant and fixtures.** The plan's "pool tenant `rg-vp-<spec>`" is a tenant of each worker's own
 *   (`workerTenant`), not the pooled `vendor-portal` one: the API accepts 30 invitations per tenant per hour
 *   (`services/host/src/rate-limit.ts:52`), and a login per test would spend that in one run. Every portal read is
 *   narrowed to the vendors the login is linked to, so each test makes a vendor of its own and points one of the
 *   worker's logins at it (`vendorSide`: the login is invited once per worker and slot, then unlinked from the
 *   last test's vendor and linked to the new one). Every count and list on the screen is that vendor's alone,
 *   whatever else the tenant holds. The plan's "fresh pool tenant, VA has no orders" (T-VP-042, 075, 080, 081)
 *   is therefore a fresh vendor. Tests that pay a bill need the company profile and the statutory catalogue
 *   (`payable`), written to the worker's tenant once, idempotently. A login that is disabled (T-VP-020) is a
 *   fresh invitation, never a shared one.
 * - **Names.** The plan's "Prakashdeep Electricals LLP" and "Sthambhan Steel Fabricators" are the vendors'
 *   trade names; the stored name carries the test and the run (`makeVendor`), so the portal head prints
 *   "<name> · T-VP-nnn · <run>". Where the plan prints the firm, the test asserts what `whoami` returned
 *   (`organisation`), which is the vendor's stored name. Order numbers (`PO-VA-01`) are the server's own;
 *   a test reads the number from the order it made. Bill numbers are the plan's literals: a bill number is
 *   unique per vendor, and every test has a vendor of its own.
 * - **Setup roles.** Vendors and links are made by admin, orders by proc, approvals and acknowledgements by
 *   finance: none of the setup goes through a role a fix to RPT-B-1 would refuse.
 * - **Every approved order a bill form needs is also accepted**, so CF-PTL-03's fix (an unaccepted order is not
 *   offered) cannot break the setup.
 * - **Rate limits (rule 11).** Every direct API call goes through `asApi`, which files its failures under the
 *   running test's own browser address. A call that is refused for want of a resolvable identity charges the
 *   address of the portal's container too when it comes from a page; the operator's rows say so.
 */

export const PORTAL = '/api/v1/portal/vendor';
export const UNREACHABLE_TITLE = 'We can’t reach Construct-O-Genie right now';
export const UNREACHABLE_BODY = 'The API is not reachable. Nothing was saved.';
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

export { asApi, expectApiNotThrottled, orderIn, ownTenantOnce, testAddress, userOf, makeVendor, type PoRef, type VendorRef, type WireLine };

// ----------------------------------------------------------- order lines --

/** Two works-contract lines at 18%: taxable ₹1,82,000.00, GST ₹32,760.00, gross ₹2,14,760.00. */
export const TWO_LINES: readonly WireLine[] = [
  { description: 'Electrical first fix, level 2: conduiting and DB dressing', hsnSac: '9954', quantityWhole: 1, quantityMillionths: 0, unitRate: '10000000', gstRate: 1800 },
  { description: 'Supply and fix modular switches and sockets', hsnSac: '8536', quantityWhole: 1, quantityMillionths: 0, unitRate: '8200000', gstRate: 1800 },
];

/** The drawer's three lines (T-VP-032): the first is 120 nos at ₹185.00. */
export const THREE_LINES: readonly WireLine[] = [
  { description: 'Supply and fix 6 A modular switch, Anchor Roma', hsnSac: '8536', quantityWhole: 120, quantityMillionths: 0, unitRate: '18500', gstRate: 1800 },
  { description: 'Rigid PVC conduit, 25 mm, with saddles', hsnSac: '3917', quantityWhole: 450, quantityMillionths: 500000, unitRate: '9200', gstRate: 1800 },
  { description: 'DB dressing, 12-way SPN, with MCBs', hsnSac: '8537', quantityWhole: 6, quantityMillionths: 0, unitRate: '435000', gstRate: 1800 },
];

/** One small line, for the tests that need many orders cheaply. */
export const ONE_LINE: readonly WireLine[] = [
  { description: 'Cable tray, 100 mm, GI', hsnSac: '7326', quantityWhole: 10, quantityMillionths: 0, unitRate: '150000', gstRate: 1800 },
];

// --------------------------------------------------------------- the vendor --

export interface Side {
  readonly tenant: Tenant;
  readonly vendor: VendorRef;
  readonly email: string;
  readonly principalId: string;
  /** The portal API as this login, from the running test's address. */
  readonly api: Api;
}

/** A tenant of this worker's own, provisioned once: admin, proc and finance are all the setup needs. */
let workerTenantMade: Promise<Tenant> | null = null;
export function workerTenant(): Promise<Tenant> {
  workerTenantMade ??= provisionTenant(`vendor-portal w${process.env['TEST_WORKER_INDEX'] ?? '0'}`, ['admin', 'proc', 'finance']);
  return workerTenantMade;
}

/** What a `beforeAll` that provisions the worker's tenant is given: the ceiling's worst case, plus a minute. */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

const desks = new Map<string, Promise<{ email: string; principalId: string }>>();

/**
 * One portal login of the worker's, pointed at `vendor` and at nothing else. The login is invited once per
 * worker and slot; later it is unlinked from whatever the last test linked and linked to this vendor. A test
 * that needs two logins at once (vendor A's and vendor B's) takes slots 0 and 1.
 */
async function deskFor(tenant: Tenant, vendor: VendorRef, slot: number): Promise<{ email: string; principalId: string }> {
  const key = `${tenant.id}:${String(slot)}`;
  let made = desks.get(key);
  if (made === undefined) {
    made = portalLogin(tenant, 'vendor', vendor.id, `Desk ${String(slot)} ${tenant.slug} ${RUN}`);
    desks.set(key, made);
    return made;
  }
  const desk = await made;
  const admin = asApi(userOf(tenant, 'admin'));
  const links = await db.many(`SELECT subject_id::text AS subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, desk.principalId]);
  for (const l of links) {
    expectStatus(await admin.del(`/api/v1/settings/vendor-accounts/${desk.principalId}/vendors/${String(l['subject_id'])}`), [200, 204], 'unlink the last vendor');
  }
  expectStatus(await admin.post(`/api/v1/settings/vendor-accounts/${desk.principalId}/vendors`, { vendorId: vendor.id }), [200, 201, 204], 'link the vendor');
  return desk;
}

/** A vendor (state 29) of this test's own, and a portal login linked to it and to nothing else. */
export async function vendorSide(testId: string, key = '', slot = 0): Promise<Side> {
  const tenant = await workerTenant();
  const vendor = await makeVendor(tenant, testId, 'Prakashdeep Electricals LLP', { state: '29', key });
  const desk = await deskFor(tenant, vendor, slot);
  return { tenant, vendor, email: desk.email, principalId: desk.principalId, api: asApi(desk.email) };
}

/** A login invited for this one test (T-VP-020 disables it, which a shared login could not survive), linked to a vendor. */
export async function ownLogin(tenant: Tenant, vendor: VendorRef, testId: string): Promise<{ email: string; principalId: string; api: Api }> {
  const login = await portalLogin(tenant, 'vendor', vendor.id, `Own ${testId} ${RUN}`);
  return { ...login, api: asApi(login.email) };
}

/** Unlink a login from every vendor it represents. */
export async function unlinkAll(tenant: Tenant, principalId: string): Promise<void> {
  const links = await db.many(`SELECT subject_id::text AS subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, principalId]);
  const admin = asApi(userOf(tenant, 'admin'));
  for (const l of links) {
    expectStatus(await admin.del(`/api/v1/settings/vendor-accounts/${principalId}/vendors/${String(l['subject_id'])}`), [200, 204], 'unlink a vendor');
  }
}

/** A second vendor linked to an existing login (a login may represent several vendors). */
export async function linkVendor(side: Side, vendor: VendorRef): Promise<void> {
  expectStatus(
    await asApi(userOf(side.tenant, 'admin')).post(`/api/v1/settings/vendor-accounts/${side.principalId}/vendors`, { vendorId: vendor.id }),
    [200, 201, 204],
    `link ${vendor.name} to ${side.email}`,
  );
}

// ------------------------------------------------------------------ orders --

/** An order issued to the vendor: raised and submitted by proc, approved by finance. */
export async function issued(side: Side, lines: readonly WireLine[] = TWO_LINES): Promise<PoRef> {
  return orderIn(side.tenant, 'approved', { vendorId: side.vendor.id, lines });
}

export async function answer(api: Api, orderId: string, decision: 'accepted' | 'rejected', remarks?: string): Promise<ApiResponse<{ id: string; decision: string }>> {
  return api.post(`${PORTAL}/orders/${orderId}/acceptance`, { decision, ...(remarks === undefined ? {} : { remarks }) });
}

/** An approved order the vendor has accepted. */
export async function accepted(side: Side, lines: readonly WireLine[] = TWO_LINES): Promise<PoRef> {
  const po = await issued(side, lines);
  expectStatus(await answer(side.api, po.id, 'accepted'), 201, `accept ${po.number}`);
  return po;
}

/** `n` approved orders for the vendor, built in small batches (each is a raise, a submit and an approval). */
export async function issuedMany(side: Side, n: number, answerThem: boolean): Promise<PoRef[]> {
  const made: PoRef[] = [];
  const BATCH = 5;
  for (let i = 0; i < n; i += BATCH) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(BATCH, n - i) }, async () => {
        const po = await issued(side, ONE_LINE);
        if (answerThem) expectStatus(await answer(side.api, po.id, 'accepted'), 201, `accept ${po.number}`);
        return po;
      }),
    );
    made.push(...batch);
  }
  return made;
}

export interface PortalOrder {
  readonly id: string;
  readonly number: string;
  readonly state: string;
  readonly taxable: string;
  readonly gst: string;
  readonly gross: string;
  readonly createdAt: string;
  readonly acceptance: string | null;
}

export async function portalOrders(api: Api, query = 'limit=200'): Promise<{ items: PortalOrder[]; count: number; summary: { unanswered: number }; nextCursor: string | null; prevCursor: string | null }> {
  return expectStatus(await api.get(`${PORTAL}/orders?${query}`), 200, 'list the vendor orders');
}

export interface AcceptanceRow {
  readonly decision: string;
  readonly vendorId: string;
  readonly decidedBy: string;
  readonly remarks: string;
}

/** Every answer recorded for an order, oldest first. */
export async function acceptanceRows(tenant: Tenant, orderId: string): Promise<AcceptanceRow[]> {
  const rows = await db.many(
    `SELECT decision, vendor_id::text AS vendor_id, decided_by::text AS decided_by, remarks
       FROM procurement.purchase_order_acceptances WHERE tenant_id = $1 AND purchase_order_id = $2 ORDER BY decided_at, id`,
    [tenant.id, orderId],
  );
  return rows.map((r) => ({ decision: String(r['decision']), vendorId: String(r['vendor_id']), decidedBy: String(r['decided_by']), remarks: String(r['remarks']) }));
}

export async function orderState(tenant: Tenant, orderId: string): Promise<string> {
  return String(await db.value(`SELECT state FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, orderId]));
}

// --------------------------------------------------------------------- bills --

export interface Answer {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/** A refusal reduced to what a test compares: status, code and message (never the request id). */
export function answerOf(r: { status: number; body: unknown }): Answer {
  const b = r.body as { code?: string; message?: string } | null;
  return { status: r.status, code: b?.code ?? '', message: b?.message ?? '' };
}

/** What the login is told for an order that does not exist: the baseline for "not issued to you". */
export async function nobodysAcceptance(api: Api): Promise<Answer> {
  return answerOf(await answer(api, randomUUID(), 'accepted'));
}

export async function nobodysBill(api: Api): Promise<Answer> {
  return answerOf(await sendBillApi(api, billBody(randomUUID(), 'PDE/RA/NOBODY', '100000')));
}

export function billBody(orderId: string, billNumber: string, amountClaimed: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { purchaseOrderId: orderId, billNumber, amountClaimed, ...extra };
}

/** `POST /portal/vendor/bills`, with a key of its own unless one is given. */
export async function sendBillApi(api: Api, body: Record<string, unknown>, key: string = randomUUID()): Promise<ApiResponse<{ id: string; billNumber: string }>> {
  return api.post(`${PORTAL}/bills`, body, { idempotencyKey: key });
}

/** A bill that must be accepted, returned with its id. */
export async function sentBill(side: Side, orderId: string, billNumber: string, amountClaimed: string, extra: Record<string, unknown> = {}): Promise<{ id: string; billNumber: string }> {
  return expectStatus(await sendBillApi(side.api, billBody(orderId, billNumber, amountClaimed, extra)), 201, `send bill ${billNumber}`);
}

export interface BillDb {
  readonly id: string;
  readonly billNumber: string;
  readonly purchaseOrderId: string;
  readonly vendorId: string;
  readonly amountClaimed: string;
  readonly periodFrom: string | null;
  readonly periodTo: string | null;
  readonly narrative: string;
  readonly state: string;
  readonly submittedBy: string;
  readonly dueOn: string | null;
  readonly paidOn: string | null;
}

function billOf(r: Record<string, unknown>): BillDb {
  return {
    id: String(r['id']),
    billNumber: String(r['bill_number']),
    purchaseOrderId: String(r['purchase_order_id']),
    vendorId: String(r['vendor_id']),
    amountClaimed: String(r['amount_claimed']),
    periodFrom: r['period_from'] === null ? null : String(r['period_from']),
    periodTo: r['period_to'] === null ? null : String(r['period_to']),
    narrative: String(r['narrative']),
    state: String(r['state']),
    submittedBy: String(r['submitted_by']),
    dueOn: r['due_on'] === null ? null : String(r['due_on']),
    paidOn: r['paid_on'] === null ? null : String(r['paid_on']),
  };
}

const BILL_COLUMNS = `id::text AS id, bill_number, purchase_order_id::text AS purchase_order_id, vendor_id::text AS vendor_id,
  amount_claimed::text AS amount_claimed, period_from::text AS period_from, period_to::text AS period_to, narrative, state,
  submitted_by::text AS submitted_by, due_on::text AS due_on, paid_on::text AS paid_on`;

/** The vendor's bills, oldest first. */
export async function billsOf(tenant: Tenant, vendorId: string): Promise<BillDb[]> {
  const rows = await db.many(`SELECT ${BILL_COLUMNS} FROM procurement.vendor_bills WHERE tenant_id = $1 AND vendor_id = $2 ORDER BY submitted_at, id`, [tenant.id, vendorId]);
  return rows.map(billOf);
}

export async function billsOfOrder(tenant: Tenant, orderId: string): Promise<BillDb[]> {
  const rows = await db.many(`SELECT ${BILL_COLUMNS} FROM procurement.vendor_bills WHERE tenant_id = $1 AND purchase_order_id = $2 ORDER BY submitted_at, id`, [tenant.id, orderId]);
  return rows.map(billOf);
}

export async function billById(tenant: Tenant, id: string): Promise<BillDb> {
  return billOf(await db.one(`SELECT ${BILL_COLUMNS} FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]));
}

/** A bill the vendor sent back-dated, for a test that reads the day the portal prints. */
export async function sqlSubmittedAt(tenant: Tenant, billId: string, utcTimestamp: string): Promise<void> {
  const rows = await sqlFixture(
    'no route sets the time a bill was submitted: the portal prints that day (T-VP-002, 047), and T-VP-083 orders payments by the day of the bill; the tests need an instant of their choosing (20:00 UTC is 01:30 IST the next day)',
    tenant.id,
    `UPDATE procurement.vendor_bills SET submitted_at = $2::timestamptz WHERE tenant_id = $1 AND id = $3 RETURNING id`,
    [utcTimestamp, billId],
  );
  expect(rows).toHaveLength(1);
}

/** An order dated at a chosen UTC instant, for a test that reads the day the portal prints. */
export async function sqlCreatedAt(tenant: Tenant, orderId: string, utcTimestamp: string): Promise<void> {
  const rows = await sqlFixture(
    'no route sets the time an order was created: the portal prints that day, and a test needs it at 20:00 UTC (01:30 IST the next day)',
    tenant.id,
    `UPDATE procurement.purchase_orders SET created_at = $2::timestamptz WHERE tenant_id = $1 AND id = $3 RETURNING id`,
    [utcTimestamp, orderId],
  );
  expect(rows).toHaveLength(1);
}

/** Disable a login. No route does (RPT-C-4). */
export async function sqlDisablePrincipal(tenant: Tenant, email: string): Promise<void> {
  const rows = await sqlFixture(
    'no route, screen or job disables a principal (report C-4)',
    tenant.id,
    `UPDATE identity.principals SET disabled_at = now() WHERE tenant_id = $1 AND email = $2 RETURNING id`,
    [email],
  );
  expect(rows).toHaveLength(1);
}

// ------------------------------------------------------------- paying a bill --

const prepared = new Set<string>();

/**
 * Put this worker's own tenant (`workerTenant()`, which every caller passes) in a state where a bill can be paid: a
 * company profile (GSTIN of state 27, PAN, a synthetic TAN) and the provisional statutory catalogue. Both calls are
 * idempotent, so the worker's first test makes them and the rest find them done.
 */
export async function payable(tenant: Tenant): Promise<void> {
  if (prepared.has(tenant.id)) return;
  const admin = asApi(userOf(tenant, 'admin'));
  expectStatus(
    await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), gstin: gstin(`co:${tenant.slug}`, '27'), pan: pan(`co:${tenant.slug}`, 'C'), tan: tanOf(tenant.slug) }),
    [200, 204],
    'set the company profile',
  );
  expectStatus(await admin.post('/api/v1/settings/tax/statutory-values'), [200, 201], 'load the provisional statutory values');
  prepared.add(tenant.id);
}

/** The vendor's TDS profile: a company under 194C, set by finance. */
export async function setCompanyProfile(side: Side): Promise<void> {
  expectStatus(
    await asApi(userOf(side.tenant, 'finance')).put(`/api/v1/purchase-orders/vendors/${side.vendor.id}/tds-profile`, {
      expectedVersion: await vendorVersion(side.vendor.id),
      tdsSection: '194C',
      tdsPayeeClass: null,
      panInoperative: false,
      constitution: 'company',
    }),
    200,
    'set the vendor TDS profile',
  );
}

export interface AckSplit {
  /** Paise strings; the claim is their sum. */
  readonly taxable: string;
  readonly gst: string;
}

/** Sum of two paise strings (test arithmetic on fixtures; the server computes every product figure). */
export function sumPaise(a: string, b: string): string {
  return String(BigInt(a) + BigInt(b));
}

export async function acknowledge(tenant: Tenant, billId: string, split: AckSplit, dueOn: string, o: { readonly held?: boolean } = {}): Promise<void> {
  expectStatus(
    await asApi(userOf(tenant, 'finance')).post(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, { taxableAmount: split.taxable, gstAmount: split.gst, dueOn }),
    200,
    'acknowledge a bill',
  );
  if (o.held !== true) await pastPaymentChain(billId);
}

export async function payBill(tenant: Tenant, billId: string, paidOn: string, reference: string): Promise<{ id: string; number: string }> {
  await submittedBeforePayment(billId, paidOn);
  return expectStatus(
    await asApi(userOf(tenant, 'finance')).post<{ id: string; number: string }>(`/api/v1/money/bills/${billId}/pay`, { paidOn, reference }, { idempotencyKey: randomUUID() }),
    201,
    'pay a bill',
  );
}

/** A bill sent by the vendor, acknowledged by finance and paid. Needs `payable(tenant)` and `setCompanyProfile(side)`. */
export async function paidBill(side: Side, orderId: string, billNumber: string, split: AckSplit, reference: string): Promise<{ id: string; billNumber: string; paymentId: string }> {
  const bill = await sentBill(side, orderId, billNumber, sumPaise(split.taxable, split.gst));
  await acknowledge(side.tenant, bill.id, split, isoDate(15));
  const payment = await payBill(side.tenant, bill.id, todayIST(), reference);
  return { id: bill.id, billNumber, paymentId: payment.id };
}

export async function paymentOfBill(tenant: Tenant, billId: string): Promise<{ id: string; netPaid: string; tdsAmount: string; tdsSection: string | null; tdsRateBp: number | null; grossAmount: string; retentionWithheld: string; paidOn: string; provisional: boolean }> {
  const r = await db.one(
    `SELECT id::text AS id, net_paid::text AS net_paid, tds_amount::text AS tds_amount, tds_section, tds_rate_bp, gross_amount::text AS gross_amount,
            retention_withheld::text AS retention_withheld, to_char(paid_on, 'YYYY-MM-DD') AS paid_on, provisional
       FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`,
    [tenant.id, billId],
  );
  return {
    id: String(r['id']),
    netPaid: String(r['net_paid']),
    tdsAmount: String(r['tds_amount']),
    tdsSection: r['tds_section'] === null ? null : String(r['tds_section']),
    tdsRateBp: r['tds_rate_bp'] === null ? null : Number(r['tds_rate_bp']),
    grossAmount: String(r['gross_amount']),
    retentionWithheld: String(r['retention_withheld']),
    paidOn: String(r['paid_on']),
    provisional: r['provisional'] === true,
  };
}

// ---------------------------------------------------------------- the demo --

export interface DemoLogin {
  readonly email: string;
  readonly name: string;
}

function demoLogin(tenant: string, pick: (t: (typeof DEMO_TENANTS)[number]) => DemoLogin): DemoLogin {
  const t = DEMO_TENANTS.find((d) => d.slug === tenant);
  if (t === undefined) throw new Error(`no demo tenant ${tenant}`);
  const p = pick(t);
  return { email: p.email, name: p.name };
}

/** Bidisha Sen, Prakashvahini Electrical Contracts (Bhitarang). */
export const BIDISHA = demoLogin('bhitarang-interiors', (t) => t.vendorPortal);
/** Venkatesh Bhat, Lepankar Paint Works (Bhitarang). */
export const VENKATESH = demoLogin('bhitarang-interiors', (t) => t.vendorDesks.find((d) => d.vendorKey === 'lepankar') ?? t.vendorPortal);
/** Rajbir Dhillon, Pathvahak Roadlines (Bhitarang). */
export const RAJBIR = demoLogin('bhitarang-interiors', (t) => t.vendorDesks.find((d) => d.vendorKey === 'pathvahak') ?? t.vendorPortal);
/** Dorjee Bhutia, Sahyadrikuta Buildcon (Samarachana). */
export const DORJEE = demoLogin('samarachana-fitouts', (t) => t.vendorPortal);
/** The Bhitarang admin, a staff login. */
export const SHALINI = demoLogin('bhitarang-interiors', (t) => t.admin);
/** The Bhitarang client login on ANU-01. */
export const ELIZABETH = demoLogin('bhitarang-interiors', (t) => t.clientPortal);

/** The id of a demo tenant. */
export async function demoTenantId(slug: string): Promise<string> {
  return String(await db.value(`SELECT id::text FROM tenancy.tenants WHERE slug = $1`, [slug]));
}

/** The id of a demo vendor by its name (the seeded names are stable). */
export async function demoVendorId(tenantId: string, namePrefix: string): Promise<string> {
  return String(await db.value(`SELECT id::text FROM procurement.vendors WHERE tenant_id = $1 AND name LIKE $2 || '%'`, [tenantId, namePrefix]));
}

// ----------------------------------------------------------------- the pages --

/** Open a portal page; a spent sign-in bucket is named before anything else reads the page. */
export async function openPortal(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expectNotThrottled(page);
  await expect(page.locator('main, .p-body').first()).toBeVisible();
}

export function h1(page: Page): Locator {
  return page.locator('.p-body h1.pt');
}

/** The sub-line under the title ("2 orders", "1 needs your answer", "3 submitted"). */
export function sub(page: Page): Locator {
  return page.locator('.p-body .pgh p.ps');
}

export function cards(page: Page): Locator {
  return page.locator('.p-body ul.card-list > li.card');
}

/** The card whose bold number is exactly `number`. */
export function card(page: Page, number: string): Locator {
  return cards(page).filter({ has: page.locator('.top b').getByText(number, { exact: true }) });
}

export function pill(scope: Locator): Locator {
  return scope.locator('.top .pill');
}

export async function pagerText(page: Page): Promise<string> {
  const p = page.locator('.p-body .pager .count');
  await expect(p).toBeVisible();
  return (await p.innerText()).replace(/\s+/g, ' ').trim();
}

export function pagerLink(page: Page, label: 'Next page' | 'Previous page'): Locator {
  return page.locator('.p-body .pager').getByRole('link', { name: label });
}

/** A card's Accept button, once React has taken the form over (it has no idempotency field to wait on). */
export async function acceptButton(scope: Locator): Promise<Locator> {
  const b = scope.getByRole('button', { name: 'Accept', exact: true });
  await expect(b).toBeVisible();
  await elementHydrated(b);
  return b;
}

/** The server action POSTs a page sends from now, and a way to wait until every one of them has answered. */
export function countPosts(page: Page): { count: () => number; settled: () => Promise<number> } {
  let started = 0;
  let finished = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST') started += 1;
  });
  page.on('requestfinished', (r) => {
    if (r.method() === 'POST') finished += 1;
  });
  page.on('requestfailed', (r) => {
    if (r.method() === 'POST') finished += 1;
  });
  return {
    count: () => started,
    /** Resolves with the count once every request has finished and the count has not moved for a second. */
    settled: async () => {
      let stableSince = Date.now();
      let last = started;
      for (let waited = 0; waited < 30_000; waited += 100) {
        await page.waitForTimeout(100);
        if (started !== last || finished !== started) {
          last = started;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= 1_000) return started;
      }
      throw new Error(`the page's POSTs did not settle: ${String(started)} started, ${String(finished)} finished`);
    },
  };
}

/** The portal's own refusal (`Refusal`): its sentence, and the code behind a disclosure. */
export function refusal(page: Page): Locator {
  return page.locator('.p-body .notice.bad');
}

// ---------------------------------------------------------- Send a bill form --

export function billForm(page: Page): Locator {
  return page.locator('#send-a-bill form');
}

export interface BillFill {
  readonly order?: string;
  readonly number?: string;
  readonly amount?: string;
  readonly from?: string;
  readonly to?: string;
  readonly narrative?: string;
}

/** Fill the Send a bill form (the order by its number; a field left out is left alone). */
export async function fillBill(form: Locator, f: BillFill): Promise<void> {
  if (f.order !== undefined) await form.getByLabel('For order', { exact: true }).selectOption({ label: f.order });
  if (f.number !== undefined) await form.getByLabel('Your bill number', { exact: true }).fill(f.number);
  if (f.amount !== undefined) await form.getByLabel('Amount', { exact: true }).fill(f.amount);
  if (f.from !== undefined) await form.getByLabel('From', { exact: true }).fill(f.from);
  if (f.to !== undefined) await form.getByLabel('To', { exact: true }).fill(f.to);
  if (f.narrative !== undefined) await form.getByLabel('What this bill covers', { exact: true }).fill(f.narrative);
}

/** Wait for the form to be React's: its submit button is there and its idempotency key is drawn. */
export async function billFormReady(page: Page): Promise<Locator> {
  const form = billForm(page);
  await expect(form.getByRole('button', { name: 'Send bill', exact: true })).toBeVisible();
  await expect(form.locator('input[name="idempotencyKey"]')).toHaveValue(/^[0-9a-f-]{36}$/);
  return form;
}

/** Click Send bill and wait until the page shows the server action's answer: the form's button reads "Send bill" again, or the action crashed the page. */
export async function sendBillClick(page: Page, form: Locator): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/bills');
  await form.getByRole('button', { name: 'Send bill', exact: true }).click();
  await answered;
  // The POST's response lands before React finishes the transition: until the button reads "Send bill" again, the
  // form still shows the previous send's notice beside "Sending…", and a wait on that notice matches the stale one
  // (T-VP-072, second bill, full run of 2026-11-04). An action that throws replaces the page with the error boundary
  // (CF-PRJ-12), where no form is left; that heading also ends the wait, so the caller's own crash check runs.
  await expect(form.getByRole('button', { name: 'Send bill', exact: true }).or(page.getByRole('heading', { level: 1, name: ERROR_PAGE }))).toBeVisible();
}

/** The form's refusal (`Notice tone="bad"`): its title and "Nothing was saved." */
export function formRefusal(form: Locator): Locator {
  return form.getByRole('alert');
}

/** The form's confirmation. */
export function formConfirmation(form: Locator): Locator {
  return form.locator('.notice[role="note"]');
}

/**
 * The refusal text the portal draws for a refused write: the server's message, then "(CODE, request <id>)".
 * CF-RG-48 makes the id read "unknown" while it is open; the tail is matched as the server writes it, never
 * pinned to a value outside `bug()`.
 */
export function requestTail(code: string): RegExp {
  return new RegExp(`\\(${code}, request [^)]+\\)`);
}

/**
 * Paise as the portal prints them, Indian grouping: `13157406` is `₹1,31,574.06`. A display format for a value
 * the test read from the database; it does no arithmetic.
 */
export function rupees(paise: string): string {
  const negative = paise.startsWith('-');
  const digits = (negative ? paise.slice(1) : paise).padStart(3, '0');
  const whole = digits.slice(0, -2);
  let grouped = whole.slice(-3);
  let rest = whole.slice(0, -3);
  while (rest.length > 0) {
    grouped = `${rest.slice(-2)},${grouped}`;
    rest = rest.slice(0, -2);
  }
  return `${negative ? '-' : ''}₹${grouped}.${digits.slice(-2)}`;
}

/** Basis points as the portal prints a rate: `2000` is `20%`, `75` is `0.75%`. */
export function percent(bp: number): string {
  const digits = String(bp).padStart(3, '0');
  const fraction = digits.slice(-2).replace(/0+$/, '');
  return fraction.length === 0 ? `${digits.slice(0, -2)}%` : `${digits.slice(0, -2)}.${fraction}%`;
}

// ------------------------------------------------------------------ J-07 --

const RETURN_WHY = 'Say why the bill goes back: the vendor reads it.';
const NOT_WAITING = 'This bill is not waiting to be acknowledged.';

async function returnReasonOf(billId: string): Promise<string | null> {
  const value = await db.value<string | null>(`SELECT return_reason FROM procurement.vendor_bills WHERE id = $1`, [billId]);
  return value === null ? null : String(value);
}

/**
 * J-07: what the server refuses of "Return to vendor", on a bill still waiting to be acknowledged: no reason (nor one of blanks), and a
 * login that does not hold `approve_payment`. Nothing is returned, and no reason is stored.
 */
export async function expectReturnRefusedBeforeReturning(finance: Api, other: Api, billId: string): Promise<void> {
  const path = `/api/v1/purchase-orders/bills/${billId}/return`;
  for (const reason of ['', '   ']) {
    const refused = await finance.post(path, { reason });
    expect(refused.status, `reason ${JSON.stringify(reason)}: ${refused.text.slice(0, 200)}`).toBe(400);
    expect(refused.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.', details: [{ path: 'reason', reason: RETURN_WHY }] });
  }
  const forbidden = await other.post(path, { reason: 'Not mine to return' });
  expect(forbidden.status, forbidden.text.slice(0, 200)).toBe(403);
  expect(forbidden.body).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot return vendor bills.' });
  expect(await db.value(`SELECT state FROM procurement.vendor_bills WHERE id = $1`, [billId]), 'still waiting').toBe('submitted');
  expect(await returnReasonOf(billId), 'no reason stored').toBeNull();
}

/**
 * J-07: a bill returned with `reason` has it stored, and the vendor's Bills page shows it on the card beside "Sent back", straight away
 * and after a reload. `vendorPage` is a signed-in page of the bill's vendor on the vendor portal.
 */
export async function expectReturnedWithReason(vendorPage: Page, billId: string, billNumber: string, reason: string): Promise<void> {
  expect(await returnReasonOf(billId), 'the reason is stored as typed').toBe(reason);
  await openPortal(vendorPage, '/bills');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await vendorPage.reload();
    const one = card(vendorPage, billNumber);
    await expect(pill(one), pass).toHaveText('Sent back');
    await expect(one.locator('.notice.bad'), pass).toContainText(reason);
  }
}

/** J-07: a bill that is no longer waiting (acknowledged, or already returned) is refused a return, in words, and keeps what it has. */
export async function expectReturnRefusedNotWaiting(finance: Api, billId: string): Promise<void> {
  const before = { state: await db.value(`SELECT state FROM procurement.vendor_bills WHERE id = $1`, [billId]), reason: await returnReasonOf(billId) };
  const refused = await finance.post(`/api/v1/purchase-orders/bills/${billId}/return`, { reason: 'Too late to send it back' });
  expect(refused.status, refused.text.slice(0, 200)).toBe(409);
  expect(refused.body).toMatchObject({ code: 'CONFLICT', message: NOT_WAITING });
  expect({ state: await db.value(`SELECT state FROM procurement.vendor_bills WHERE id = $1`, [billId]), reason: await returnReasonOf(billId) }).toEqual(before);
}
