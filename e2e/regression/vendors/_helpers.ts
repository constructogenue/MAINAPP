import { expect, type Dialog, type Locator, type Page, type Response } from '@playwright/test';
import { expectStatus, type Api, acceptOrder } from '../support/api';
import { db, sqlFixture, type Row, vendorVersion, companyVersion } from '../support/db';
import { RUN } from '../support/env';
import { elementHydrated, formHydrated } from '../support/hydration';
import { financialYear, gstin, isoDate, pan, todayIST, uniqueCode, uniqueName } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { portalLogin, type Role, type Tenant } from '../support/tenants';
import { tanOf } from '../money/_helpers';
import {
  L2,
  L3,
  PO,
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  asApi,
  expectApiNotThrottled,
  expectCrashPage,
  expectNotThrottled,
  goesTo,
  open,
  orderIn,
  ownTenantOnce,
  testAddress,
  userOf,
  type PoRef,
} from '../orders/_helpers';
import { pastPaymentChain } from '../support/decisions';

/**
 * Module-local helpers for T-VEN: vendors, agreed rates and transporter declarations
 * (`/vendors`, `/vendors/[id]`, `/vendors/rate-contracts`; plan `40-orders-vendors-stock-site.md`).
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenants.** Every figure on these lists is the whole tenant's (the stats, the "No PAN or GSTIN" chip, the
 *   counts in a filter's options), and the pooled tenant is written to by every worker. So each spec file runs in a
 *   tenant of its own, provisioned once per worker (`ownTenantOnce`, orders' helper), and a row whose assertion is a
 *   tenant-wide literal or an exact search population runs in a population built for it: `freshTenant`, or a
 *   read-only population shared by the rows that read it (`list.spec.ts` builds one). Rows that write use names and
 *   codes of their own, so a count is always scoped to the test's own vendor.
 * - **Literals.** The plan's `HAS-01`, `SFB-02`, `GHM-04`, `KRL-03` and `RC-HVAC-01` are used verbatim in a tenant that
 *   no other test writes to. In a tenant that other tests write to, codes and GSTINs are generated per test (a code is
 *   unique per tenant, and the database survives a `--reuse` run), and the assertion names the generated value. A
 *   generated GSTIN or PAN has a valid check digit (`support/ids.ts`).
 * - **Dates.** The plan's `RC-HVAC-01` runs 2026-04-01 to 2027-03-31. A contract that has ended stops being in force,
 *   so contracts are dated relative to today (IST). The two boundary rows keep the plan's meaning with relative days:
 *   T-VEN-069 builds its days from the first day of today's financial year, T-VEN-088 from today.
 * - **A pending form.** The plan's "Registering…", "Saving…" and "Recording…" states last a few milliseconds, so the
 *   double-click rows hold the form's POST for a second in the browser (`page.route`) to read them.
 * - **The E4 rows** (RPT-B-1: no route checks a role) read the form being drawn for a role without the module only
 *   while N-01 is open (the page itself is reachable); the API half stands alone.
 * - **Setup roles.** Vendors are registered by `proc`, tax profiles set by `finance`, trade packages added by `admin`,
 *   evidence stored by `accountant`: every one holds what its step needs, so no setup depends on a permission the plan
 *   says is missing (RPT-B-1).
 * - **Paging.** The pager prints `Total <n> vendors · <per page> per page · <from>–<to>` (`ListPager`); the plan's
 *   "1–12 of 30" is read as 12 per page (`?limit=12`) and asserted as printed.
 * - **Wide window.** Row controls and headers in priority-3 columns are hidden between 520 and 1100 px (CF-RG-35), so a
 *   test that reads one sets {@link WIDE}.
 * - **Crash page.** Next's own page for an uncaught server error: CF-PRJ-12 (the contract client throws on a value the
 *   contract refuses, `packages/contracts/src/api/client.ts:152`) is asserted by it.
 */

export { PROVISION, UNREACHABLE_BODY, UNREACHABLE_TITLE, asApi, expectApiNotThrottled, expectCrashPage, expectNotThrottled, goesTo, open, ownTenantOnce, testAddress, userOf };
export { formHydrated, elementHydrated };

/** A wide window: row controls in priority-3 columns are hidden below 1100 px (CF-RG-35). */
export const WIDE = { width: 1700, height: 1000 } as const;

export const VENDORS = `${PO}/vendors`;
export const CONTRACTS = `${PO}/rate-contracts`;
export const LIBRARY = '/api/v1/rollups/rate-library';

// ----------------------------------------------------------------- vendors --

export interface VendorSpec {
  readonly code: string;
  readonly name: string;
  readonly gstin?: string | null;
  readonly pan?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly address?: string | null;
}

export interface VendorRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly gstin: string | null;
  readonly pan: string | null;
  readonly version: number;
}

/** The plan's vendors, with the identifiers the plan prints (valid check digits). */
export const HAS = {
  code: 'HAS-01',
  name: 'M/s. Himanil Air Systems Private Limited',
  gstin: '29AAHCH4821K1ZA',
  pan: 'AAHCH4821K',
  email: 'accounts@himanil-air.example',
  phone: '080 4112 7788',
  address: 'Plot 14, Peenya Industrial Area, Bengaluru 560058',
} as const satisfies VendorSpec;
export const SFB = { code: 'SFB-02', name: 'Sahyadri Fabricators', gstin: '27ABCFS7314M1ZU', pan: 'ABCFS7314M' } as const satisfies VendorSpec;
export const KRL = { code: 'KRL-03', name: 'Kishore Roadlines', gstin: '27BQRPK5521L1ZB', pan: 'BQRPK5521L' } as const satisfies VendorSpec;
export const GHM = { code: 'GHM-04', name: 'Ganesh Hardware Mart' } as const satisfies VendorSpec;

/** The request body `createVendor` takes from a spec: only what is given. */
function vendorBody(s: VendorSpec): Record<string, string> {
  const body: Record<string, string> = { name: s.name, code: s.code };
  for (const k of ['gstin', 'pan', 'email', 'phone', 'address'] as const) {
    const v = s[k];
    if (typeof v === 'string') body[k] = v;
  }
  return body;
}

/** Register a vendor through the API, as `proc` (the plan's role for registering). */
export async function registerVendor(tenant: Tenant, spec: VendorSpec, as: Api = asApi(userOf(tenant, 'proc'))): Promise<VendorRef> {
  const made = expectStatus(await as.post<VendorRef>(VENDORS, vendorBody(spec)), 201, `register vendor ${spec.code}`);
  return { id: made.id, code: spec.code, name: spec.name, gstin: spec.gstin ?? null, pan: spec.pan ?? null, version: made.version };
}

/**
 * A vendor of the test's own in a tenant other tests write to: the code and name carry the test and the run, the GSTIN
 * and PAN are generated (valid check digits) unless `bare` leaves them off.
 */
export async function ownVendor(
  tenant: Tenant,
  testId: string,
  base: string,
  o: { key?: string; bare?: boolean; holder?: 'C' | 'P' | 'F'; state?: '27' | '29'; phone?: string; email?: string; address?: string; as?: Api } = {},
): Promise<VendorRef> {
  const key = `${testId}${o.key ?? ''}`;
  const seed = `${key}:${RUN}`;
  const holder = o.holder ?? 'F';
  return registerVendor(
    tenant,
    {
      code: uniqueCode('RGV', key, 40),
      name: uniqueName(base, key),
      ...(o.bare === true ? {} : { gstin: gstin(seed, o.state ?? '27', holder), pan: pan(seed, holder) }),
      ...(o.phone === undefined ? {} : { phone: o.phone }),
      ...(o.email === undefined ? {} : { email: o.email }),
      ...(o.address === undefined ? {} : { address: o.address }),
    },
    o.as,
  );
}

export interface VendorRowDb {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly status: string;
  readonly gstin: string | null;
  readonly pan: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly address: string | null;
  readonly tdsSection: string | null;
  readonly tdsPayeeClass: string | null;
  readonly panInoperative: boolean;
  readonly constitution: string | null;
  readonly version: number;
}

const nullable = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

const VENDOR_SQL = `SELECT id::text AS id, name, code, status, gstin, pan, email, phone, address, tds_section, tds_payee_class,
       pan_inoperative, constitution, version FROM procurement.vendors`;

function toVendorRow(r: Row): VendorRowDb {
  return {
    id: String(r['id']),
    name: String(r['name']),
    code: String(r['code']),
    status: String(r['status']),
    gstin: nullable(r['gstin']),
    pan: nullable(r['pan']),
    email: nullable(r['email']),
    phone: nullable(r['phone']),
    address: nullable(r['address']),
    tdsSection: nullable(r['tds_section']),
    tdsPayeeClass: nullable(r['tds_payee_class']),
    panInoperative: r['pan_inoperative'] === true,
    constitution: nullable(r['constitution']),
    version: Number(r['version']),
  };
}

/** One vendor row of the tenant. */
export async function vendorRow(tenant: Tenant, id: string): Promise<VendorRowDb> {
  return toVendorRow(await db.one(`${VENDOR_SQL} WHERE tenant_id = $1 AND id = $2`, [tenant.id, id]));
}

/** The tenant's vendors with this code, exact (a different case is a different row, D-11). */
export async function vendorsWithCode(tenant: Tenant, code: string): Promise<VendorRowDb[]> {
  return (await db.many(`${VENDOR_SQL} WHERE tenant_id = $1 AND code = $2 ORDER BY created_at`, [tenant.id, code])).map(toVendorRow);
}

export async function vendorsWithName(tenant: Tenant, name: string): Promise<VendorRowDb[]> {
  return (await db.many(`${VENDOR_SQL} WHERE tenant_id = $1 AND name = $2 ORDER BY created_at`, [tenant.id, name])).map(toVendorRow);
}

export async function vendorsWithGstin(tenant: Tenant, g: string): Promise<VendorRowDb[]> {
  return (await db.many(`${VENDOR_SQL} WHERE tenant_id = $1 AND gstin = $2 ORDER BY created_at`, [tenant.id, g])).map(toVendorRow);
}

/** How many vendors the tenant holds. */
export async function vendorCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.vendors WHERE tenant_id = $1`, [tenant.id]));
}

/** `updateVendor`'s body from a vendor row, with the changes given. */
export function editBody(v: VendorRowDb, change: Partial<Record<'name' | 'code' | 'status' | 'gstin' | 'pan' | 'email' | 'phone' | 'address', string | null>> & { expectedVersion?: number } = {}): Record<string, unknown> {
  const merged: Record<string, string | null> = {
    name: v.name,
    code: v.code,
    status: v.status,
    gstin: v.gstin,
    pan: v.pan,
    email: v.email,
    phone: v.phone,
    address: v.address,
  };
  for (const [k, val] of Object.entries(change)) if (k !== 'expectedVersion') merged[k] = val as string | null;
  const body: Record<string, unknown> = { expectedVersion: change.expectedVersion ?? v.version };
  for (const [k, val] of Object.entries(merged)) if (val !== null) body[k] = val;
  return body;
}

/** Set a vendor active or inactive (`updateVendor` under its current version), as proc. */
export async function setStatus(tenant: Tenant, id: string, status: 'active' | 'inactive'): Promise<void> {
  const v = await vendorRow(tenant, id);
  expectStatus(await asApi(userOf(tenant, 'proc')).patch(`${VENDORS}/${id}`, editBody(v, { status })), 200, `set vendor ${v.code} ${status}`);
}

/**
 * What a refusal for a role without the grant says, now that RPT-B-1's fix names its words
 * (`services/host/src/api/authorize.ts`): "You cannot <what>." — the API's message,
 * and the form's refusal title (`.t`, not the whole alert, which goes on to "Nothing was saved."): that same message,
 * then "(FORBIDDEN, request <id>)".
 */
export const NO_PERMISSION_MESSAGE = /^You cannot [^.]+\.$/;
export const NO_PERMISSION_NOTICE = /^You cannot [^.]+\. \(FORBIDDEN, request [^)]+\)$/;

/**
 * What a refused page looks like once N-01 is fixed. N-01's Expected is "not found for a module that is off, refused for
 * an action not held", so the page is exactly one of: the not-found state ("… could not be found") or a refusal alert.
 * Either way the frame stands, it is not Next's error page, and none of `hidden` (a vendor's name) is on the page.
 */
export async function expectPageRefused(page: Page, who: string, hidden: readonly string[] = []): Promise<void> {
  await expect(page.locator('header.topbar'), who).toBeVisible();
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i), who).toHaveCount(0);
  const notFound = page.locator('main .empty b.es-h').filter({ hasText: /could not be found$/ });
  const alert = page.locator('main [role="alert"]');
  await expect
    .poll(async () => Number((await notFound.count()) > 0) + Number((await alert.count()) > 0), { message: `${who}: the page is the not-found state or a refusal alert, exactly one` })
    .toBe(1);
  for (const name of hidden) await expect(page.getByText(name), `${who}: ${name}`).toHaveCount(0);
}

/** Every key of a JSON value, at any depth. */
export function keysOf(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) keysOf(v, into);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      into.push(k);
      keysOf(v, into);
    }
  }
  return into;
}

/** How many server-action POSTs the page has sent, and a wait until every one of them has been answered. */
export function watchPosts(page: Page): { count: () => number; settled: () => Promise<void> } {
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
    settled: async () => {
      await expect.poll(() => started > 0 && started === finished).toBe(true);
    },
  };
}

/** A synthetic bank account on a vendor: no route writes one (VEND-02 keeps them out of every read), so the fixture plants it. */
export const BANK = { accountName: 'Anuvaad Settlement Account', accountNumber: '50100098765432', ifsc: 'HDFC0001234', bankName: 'HDFC Bank' } as const;

export async function plantBankAccount(tenant: Tenant, vendorId: string): Promise<void> {
  await sqlFixture(
    'no route writes a vendor bank account (VEND-02 keeps them out of every read), so the watch on them needs one planted',
    tenant.id,
    `INSERT INTO procurement.vendor_bank_accounts (tenant_id, id, vendor_id, account_name, account_number, ifsc, bank_name, is_primary)
     VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, $6, true)`,
    [vendorId, BANK.accountName, BANK.accountNumber, BANK.ifsc, BANK.bankName],
  );
}

/** The vendor's TDS profile, as the API takes it. */
export interface TdsProfile {
  readonly tdsSection: '194C' | '194I' | '194J' | '194Q' | null;
  readonly tdsPayeeClass: 'plant_machinery' | 'land_building' | 'technical' | 'professional' | null;
  readonly panInoperative: boolean;
  readonly constitution: 'individual' | 'huf' | 'firm' | 'company' | 'other' | null;
}

export async function setTds(as: Api, vendorId: string, p: Partial<TdsProfile> & Pick<TdsProfile, 'tdsSection'>): Promise<void> {
  expectStatus(
    await as.put(`${VENDORS}/${vendorId}/tds-profile`, { expectedVersion: await vendorVersion(vendorId), tdsPayeeClass: null, panInoperative: false, constitution: null, ...p }),
    200,
    `set the TDS profile of ${vendorId}`,
  );
}

// ------------------------------------------------------------ trades, rates --

/** A trade package, added by admin (a rate contract naming a trade that does not exist is refused). */
export async function addTrade(tenant: Tenant, code: string): Promise<void> {
  const admin = asApi(userOf(tenant, 'admin'));
  const have = expectStatus(await admin.get<{ items: Array<{ code: string }> }>('/api/v1/settings/trade-packages'), 200, 'list trades');
  if (have.items.some((i) => i.code === code)) return;
  expectStatus(await admin.post('/api/v1/settings/trade-packages', { code, name: code }), 201, `add trade ${code}`);
}

export interface RateItem {
  readonly tradeCode: string;
  readonly description: string;
  readonly uom: string;
  /** Paise. */
  readonly contractRate: string;
  readonly validFrom: string;
  readonly validTo: string;
}

export interface ContractRef {
  readonly id: string;
  readonly number: string;
  readonly vendorId: string;
}

/** The plan's `rcHVAC`: HVAC, "GI rectangular duct, 24 gauge", per m, ₹850.00 — dated to be in force today. */
export function ductItem(over: Partial<RateItem> = {}): RateItem {
  return {
    tradeCode: 'HVAC',
    description: 'GI rectangular duct, 24 gauge',
    uom: 'm',
    contractRate: '85000',
    validFrom: isoDate(-30),
    validTo: isoDate(300),
    ...over,
  };
}

/** Record a rate contract through the API, as `proc`, with the items given. */
export async function recordContract(
  tenant: Tenant,
  vendorId: string,
  number: string,
  items: readonly RateItem[],
  o: { status?: 'draft' | 'active'; title?: string; as?: Api } = {},
): Promise<ContractRef> {
  const as = o.as ?? asApi(userOf(tenant, 'proc'));
  const made = expectStatus(
    await as.post<{ id: string }>(CONTRACTS, { vendorId, number, title: o.title ?? 'HVAC ducting', status: o.status ?? 'active', items }),
    201,
    `record contract ${number}`,
  );
  return { id: made.id, number, vendorId };
}

export interface ContractDb {
  readonly id: string;
  readonly number: string;
  readonly status: string;
  readonly vendorId: string;
  readonly title: string;
}

export async function contractsNumbered(tenant: Tenant, number: string): Promise<ContractDb[]> {
  const rows = await db.many(
    `SELECT id::text AS id, number, status, vendor_id::text AS vendor_id, title FROM procurement.rate_contracts WHERE tenant_id = $1 AND number = $2 ORDER BY created_at`,
    [tenant.id, number],
  );
  return rows.map((r) => ({ id: String(r['id']), number: String(r['number']), status: String(r['status']), vendorId: String(r['vendor_id']), title: String(r['title']) }));
}

export interface ItemDb {
  readonly tradeCode: string;
  readonly description: string;
  readonly uom: string;
  readonly contractRate: string;
  readonly validFrom: string;
  readonly validTo: string;
}

export async function itemsOf(tenant: Tenant, contractId: string): Promise<ItemDb[]> {
  const rows = await db.many(
    `SELECT trade_code, description, uom, contract_rate::text AS contract_rate, valid_from::text AS valid_from, valid_to::text AS valid_to
       FROM procurement.rate_contract_items WHERE tenant_id = $1 AND contract_id = $2 ORDER BY valid_from, trade_code`,
    [tenant.id, contractId],
  );
  return rows.map((r) => ({
    tradeCode: String(r['trade_code']),
    description: String(r['description']),
    uom: String(r['uom']),
    contractRate: String(r['contract_rate']),
    validFrom: String(r['valid_from']),
    validTo: String(r['valid_to']),
  }));
}

/** How many contracts, and how many rate items, the tenant holds for a vendor. */
export async function contractCounts(tenant: Tenant, vendorId: string): Promise<{ contracts: number; items: number }> {
  const r = await db.one(
    `SELECT (SELECT count(*) FROM procurement.rate_contracts WHERE tenant_id = $1 AND vendor_id = $2)::int AS contracts,
            (SELECT count(*) FROM procurement.rate_contract_items WHERE tenant_id = $1 AND vendor_id = $2)::int AS items`,
    [tenant.id, vendorId],
  );
  return { contracts: Number(r['contracts']), items: Number(r['items']) };
}

/** Every contract number of the tenant. */
export async function contractNumbers(tenant: Tenant): Promise<string[]> {
  return (await db.many(`SELECT number FROM procurement.rate_contracts WHERE tenant_id = $1 ORDER BY number`, [tenant.id])).map((r) => String(r['number']));
}

// ----------------------------------------------------------- declarations --

function syntheticPdf(title: string): Buffer {
  return Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\n% ${title}\ntrailer << /Root 1 0 R >>\n%%EOF\n`, 'latin1');
}

/**
 * `vaultDoc(v, f)`: the accountant (who holds `upload_document`) stores a small PDF through the presigned upload and
 * registers it in the vault against entity `vendor`/`v`.
 */
export async function vaultDoc(tenant: Tenant, vendorId: string, fileName: string): Promise<{ id: string; fileName: string }> {
  const accountant = asApi(userOf(tenant, 'accountant'));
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
  const doc = expectStatus(
    await accountant.post<{ id: string }>('/api/v1/workflow/documents', { objectKey: form.objectKey, entityType: 'vendor', entityId: vendorId, fileName }),
    [200, 201],
    'register the document',
  );
  return { id: doc.id, fileName };
}

export const DECLARATIONS = (vendorId: string): string => `${VENDORS}/${vendorId}/transporter-declarations`;

export interface DeclarationDb {
  readonly id: string;
  readonly pan: string;
  readonly financialYear: string;
  readonly goodsCarriageConfirmed: boolean;
  readonly declaredOn: string;
  readonly evidenceDocumentId: string;
  readonly recordedBy: string | null;
  readonly vendorName: string;
}

export async function declarationsOf(tenant: Tenant, vendorId: string): Promise<DeclarationDb[]> {
  const rows = await db.many(
    `SELECT id::text AS id, pan, financial_year, goods_carriage_confirmed, declared_on::text AS declared_on,
            evidence_document_id::text AS evidence_document_id, recorded_by::text AS recorded_by, vendor_name
       FROM procurement.transporter_declarations WHERE tenant_id = $1 AND vendor_id = $2 ORDER BY financial_year`,
    [tenant.id, vendorId],
  );
  return rows.map((r) => ({
    id: String(r['id']),
    pan: String(r['pan']),
    financialYear: String(r['financial_year']),
    goodsCarriageConfirmed: r['goods_carriage_confirmed'] === true,
    declaredOn: String(r['declared_on']),
    evidenceDocumentId: String(r['evidence_document_id']),
    recordedBy: nullable(r['recorded_by']),
    vendorName: String(r['vendor_name']),
  }));
}

/** A 194C vendor with a PAN: the transporter `vKRL`, ready for a declaration. */
export async function transporter(tenant: Tenant, testId: string, o: { key?: string; evidence?: boolean } = {}): Promise<VendorRef & { evidence: { id: string; fileName: string } | null }> {
  const key = `${testId}${o.key ?? ''}`;
  const seed = `${key}:${RUN}`;
  const vendor = await registerVendor(tenant, {
    code: uniqueCode('KRL', key, 40),
    name: uniqueName('Kishore Roadlines', key),
    gstin: gstin(seed, '27', 'P'),
    pan: pan(seed, 'P'),
  });
  await setTds(asApi(userOf(tenant, 'finance')), vendor.id, { tdsSection: '194C', constitution: 'individual' });
  const evidence = o.evidence === false ? null : await vaultDoc(tenant, vendor.id, `KRL-194C6-declaration-${financialYear(todayIST())}-${vendor.code}.pdf`);
  return { ...vendor, evidence };
}

/**
 * Date an order to the latest 20:00 UTC that has already passed. 20:00 UTC is 01:30 IST the next day, so the UTC day and
 * India's day differ whatever the hour of the run, and the planted time is never in the future. No route dates an
 * order, so the fixture writes it.
 */
export async function plantEvening(tenant: Tenant, orderId: string): Promise<{ utc: string; ist: string }> {
  const now = new Date();
  const evening = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 20, 0, 0));
  if (evening.getTime() > now.getTime()) evening.setUTCDate(evening.getUTCDate() - 1);
  const utc = evening.toISOString().slice(0, 10);
  const ist = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(evening);
  await sqlFixture(
    'no route dates an order: an evening already past is planted so the UTC day and the IST day differ whatever the hour of the run',
    tenant.id,
    `UPDATE procurement.purchase_orders SET created_at = $2::timestamptz WHERE tenant_id = $1 AND id = $3`,
    [evening.toISOString(), orderId],
  );
  return { utc, ist };
}

// ----------------------------------------------------------- paying a bill --

/**
 * A tenant a bill can be paid in: the company profile (GSTIN of state 27, PAN, a synthetic TAN) and the provisional
 * statutory values loaded, as the money module's world has them.
 */
export const payTenantOf = ownTenantOnce('vendors-pay', ['admin', 'proc', 'finance', 'accountant'], async (t) => {
  const admin = asApi(userOf(t, 'admin'));
  expectStatus(await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(t.id), gstin: gstin(`co:${t.slug}`, '27'), pan: pan(`co:${t.slug}`, 'C'), tan: tanOf(t.slug) }), [200, 204], 'set the company profile');
  expectStatus(await admin.post('/api/v1/settings/tax/statutory-values'), [200, 201], 'load the provisional statutory values');
});

export interface BillRef {
  readonly id: string;
  readonly orderId: string;
  readonly orderNumber: string;
}

/**
 * An approved order to the vendor (one line, no GST) and a bill the vendor sends through the portal and finance
 * acknowledges: `taxable` and `gst` in paise, the claim their sum. Returns the bill ready to pay.
 */
export async function acknowledgedBill(
  tenant: Tenant,
  vendor: VendorRef,
  o: { description: string; taxable: string; gst: string; billNumber: string },
): Promise<BillRef> {
  const claim = String(BigInt(o.taxable) + BigInt(o.gst));
  const order = await orderIn(tenant, 'approved', {
    vendorId: vendor.id,
    lines: [{ description: o.description, hsnSac: '9954', quantityWhole: 1, quantityMillionths: 0, unitRate: String(BigInt(claim) * 2n), gstRate: 0 }],
  });
  const login = await portalLogin(tenant, 'vendor', vendor.id, `Vendor ${vendor.code}`);
  await acceptOrder(login.email, order.id);
  const made = expectStatus(
    await asApi(login.email).post<{ id: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: order.id, billNumber: o.billNumber, amountClaimed: claim, narrative: 'Running bill' }),
    201,
    `submit bill ${o.billNumber}`,
  );
  expectStatus(
    await asApi(userOf(tenant, 'finance')).post(`/api/v1/purchase-orders/bills/${made.id}/acknowledge`, { taxableAmount: o.taxable, gstAmount: o.gst, dueOn: isoDate(15) }),
    200,
    `acknowledge ${o.billNumber}`,
  );
  await pastPaymentChain(made.id);
  return { id: made.id, orderId: order.id, orderNumber: order.number };
}

export interface PaymentDb {
  readonly id: string;
  readonly section: string | null;
  readonly payeeClass: string | null;
  readonly rateBp: number | null;
  readonly tds: string;
  readonly reason: string;
  readonly taxable: string;
}

/** The payment of a bill in this tenant, or null. */
export async function paymentOfBill(tenant: Tenant, billId: string): Promise<PaymentDb | null> {
  const r = await db.maybe(
    `SELECT id::text AS id, tds_section, tds_payee_class, tds_rate_bp, tds_amount::text AS tds, tds_reason, taxable_amount::text AS taxable
       FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`,
    [tenant.id, billId],
  );
  if (r === undefined) return null;
  return {
    id: String(r['id']),
    section: nullable(r['tds_section']),
    payeeClass: nullable(r['tds_payee_class']),
    rateBp: r['tds_rate_bp'] === null ? null : Number(r['tds_rate_bp']),
    tds: String(r['tds']),
    reason: String(r['tds_reason']),
    taxable: String(r['taxable']),
  };
}

/** Pay a bill as finance, through the API (`payBill`). */
export function payBill(tenant: Tenant, billId: string, reference: string): Promise<import('../support/api').ApiResponse<Record<string, unknown>>> {
  return asApi(userOf(tenant, 'finance')).post<Record<string, unknown>>(`/api/v1/money/bills/${billId}/pay`, { paidOn: todayIST(), reference });
}

// ------------------------------------------------------------------ pages --

export function h1(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

export function sub(page: Page): Locator {
  return page.locator('main header.pgh p.ps');
}

export function emptyState(page: Page): Locator {
  return page.locator('main .empty');
}

/** The refusal a `Form` draws: `<Notice tone="bad" title=message>Nothing was saved.</Notice>`. */
export function refusalOf(scope: Locator): Locator {
  return scope.getByRole('alert');
}

/** The success a `Form` draws: a neutral notice (`role="note"`). */
export function confirmationOf(scope: Locator): Locator {
  return scope.locator('.notice[role="note"]:not(.warn):not(.bad):not(.info)');
}

/** The vendors table. */
export function vendorTable(page: Page): Locator {
  return page.getByRole('table', { name: 'Vendors' });
}

/** The agreed-rates table (`ListTable label="Agreed rates"`). */
export function rateTable(page: Page): Locator {
  return page.getByRole('table', { name: 'Agreed rates' });
}

export function vendorSearch(page: Page): Locator {
  return page.getByRole('searchbox', { name: 'Search vendors' });
}

/** Search the vendors list: type, press Enter, wait for the address to change. */
export async function searchVendors(page: Page, text: string): Promise<void> {
  const box = vendorSearch(page);
  await box.fill(text);
  await goesTo(page, () => box.press('Enter'));
}

/** The vendor names the list draws, in order. */
export async function listedVendors(page: Page): Promise<string[]> {
  await expect(vendorTable(page).or(emptyState(page))).toBeVisible();
  return (await vendorTable(page).locator('tbody tr td[data-p="1"] > span > a').allTextContents()).map((s) => s.trim());
}

export function vendorListRow(page: Page, name: string): Locator {
  return vendorTable(page)
    .locator('tbody tr')
    .filter({ has: page.getByRole('link', { name, exact: true }) });
}

/** The sub line under a vendor's name in the list ("HAS-01", "KRL-03 · inactive", "GHM-04 · no PAN or GSTIN"). */
export function vendorSubLine(page: Page, name: string): Locator {
  return vendorListRow(page, name).locator('td[data-p="1"] .sub:not(.alt)');
}

/** The list's column heads, in order (the selection column has none). */
export async function columnHeads(page: Page): Promise<string[]> {
  await expect(page.locator('main table.lv-t').first()).toBeVisible();
  return (await page.locator('main table.lv-t thead th:not(.check)').allTextContents()).map((s) => s.trim());
}

/** A stat tile by its label. */
export const statOf = (page: Page, label: string): Locator => page.locator('.stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });

/** The pager's count line as read, the per-page menu's options left out. */
export async function pagerLine(page: Page): Promise<string> {
  const count = page.locator('main .pager .count');
  await expect(count).toBeVisible();
  return count.evaluate((el) => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.per-pop').forEach((n) => n.remove());
    return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
  });
}

/** One applied-filter chip by its label: its text is the label then the value. */
export function chip(page: Page, label: string): Locator {
  return page.locator('main .chips .tag').filter({ has: page.locator('.tk', { hasText: new RegExp(`^${label}$`) }) });
}

export function chips(page: Page): Locator {
  return page.locator('main .chips .tag');
}

/** Choose a toolbar filter by its label and option label, then Apply. */
export async function chooseFilter(page: Page, label: string, option: { label: string } | string): Promise<void> {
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

/** A section of a record page by its title. */
export function section(page: Page, title: string): Locator {
  return page.locator('main section.card').filter({ has: page.locator('h2.ct').filter({ hasText: new RegExp(`^${title}`) }) });
}

/** A header fact ("Code", "GSTIN", "PAN", "Deducted under") of the vendor record. */
export function fact(page: Page, label: string): Locator {
  return page.locator('main header.pgh dl.pgh-f > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${label}$`) }) }).locator('dd');
}

/** Click a submit button and wait for the server action's answer. */
export async function press(page: Page, button: Locator, how: 'click' | 'dblclick' = 'click'): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  if (how === 'click') await button.click();
  else await button.dblclick();
  await answered;
}

/**
 * Click "Delete this vendor" and carry the delete through, returning how many confirmations were asked for. While CF-PO-11
 * is open one click deletes: no confirmation, and the answer is the POST. Once it is fixed the click asks first, and the
 * plan does not say how: a native `window.confirm` (accepted by a `dialog` handler), a dialog drawn in the page, or a
 * button that appears inline (named confirm, yes, delete or remove, other than the Delete button itself). Any counts as
 * one, and the POST is awaited after it. The listeners are removed on the way out.
 */
export async function deleteVendorUi(page: Page, how: 'click' | 'dblclick' = 'click'): Promise<number> {
  let native = 0;
  let posted = false;
  const onDialog = (d: Dialog): void => {
    native += 1;
    void d.accept();
  };
  const onResponse = (r: Response): void => {
    if (r.request().method() === 'POST') posted = true;
  };
  page.on('dialog', onDialog);
  page.on('response', onResponse);
  try {
    const button = deleteForm(page).getByRole('button', { name: 'Delete this vendor' });
    if (how === 'click') await button.click();
    else await button.dblclick();
    const confirm = page.getByRole('button', { name: /^(confirm|yes|delete|remove)/i }).filter({ hasNotText: /^Delete this vendor$/ });
    await expect.poll(async () => posted || (await confirm.count()) > 0).toBe(true);
    let inPage = 0;
    if (!posted) {
      inPage = 1;
      await confirm.first().click();
      await expect.poll(() => posted).toBe(true);
    }
    return native + inPage;
  } finally {
    page.off('dialog', onDialog);
    page.off('response', onResponse);
  }
}

/**
 * A refusal's reason is drawn at the field, in the alert, or in both (`action-state.ts`: the banner says what failed and
 * the field says where, and neither replaces the other): at least one of them carries the words.
 */
export async function expectReasonShown(scope: Locator, words: string | RegExp): Promise<void> {
  const atField = scope.locator('.field.invalid .err').filter({ hasText: words });
  const inAlert = scope.getByRole('alert').filter({ hasText: words });
  await expect.poll(async () => (await atField.count()) + (await inAlert.count())).toBeGreaterThan(0);
}

/** The register-vendor form (`/vendors?new=1`). */
export function registerForm(page: Page): Locator {
  return page.locator('#register-vendor form');
}

export const registerButton = (page: Page): Locator => registerForm(page).getByRole('button', { name: 'Register vendor' });

export async function openRegister(page: Page): Promise<void> {
  await open(page, '/vendors?new=1');
  await expect(registerForm(page)).toBeVisible();
  await formHydrated(registerButton(page));
}

export interface Typed {
  code?: string;
  name?: string;
  gstin?: string;
  pan?: string;
  email?: string;
  phone?: string;
  address?: string;
}

/** Type the register form's fields. */
export async function fillRegister(page: Page, v: Typed): Promise<void> {
  const f = registerForm(page);
  if (v.code !== undefined) await f.getByLabel('Vendor code', { exact: true }).fill(v.code);
  if (v.name !== undefined) await f.getByLabel('Legal name', { exact: true }).fill(v.name);
  if (v.gstin !== undefined) await f.getByLabel('GSTIN', { exact: true }).fill(v.gstin);
  if (v.pan !== undefined) await f.getByLabel('PAN', { exact: true }).fill(v.pan);
  if (v.email !== undefined) await f.getByLabel('Email', { exact: true }).fill(v.email);
  if (v.phone !== undefined) await f.getByLabel('Phone', { exact: true }).fill(v.phone);
  if (v.address !== undefined) await f.getByLabel('Address', { exact: true }).fill(v.address);
}

/**
 * A refusal that marks a field: exactly one field of the form is drawn invalid, it is the one named, and (when given)
 * its message holds the words.
 */
export async function expectFieldRefused(scope: Locator, label: string, message?: string): Promise<void> {
  const bad = scope.locator('.field.invalid');
  await expect(bad.locator('label')).toHaveText([label]);
  if (message !== undefined) await expect(bad.locator('.err')).toContainText(message);
}

/** Take a control out of the browser's own validation, so the server's answer can be read. */
export async function stripRequired(control: Locator): Promise<void> {
  await control.evaluate((el) => {
    el.removeAttribute('required');
  });
}

/**
 * The vendor record page's forms, found by a field each holds that never changes: the submit button's label changes
 * while a save is pending ("Saving…"), so a locator that looks for the button would lose the form mid-save.
 */
export function detailsForm(page: Page): Locator {
  // keyed on the GSTIN input, which only this form holds (the version it sends is a hidden field another form may gain)
  return page.locator('main form:has(input[name="gstin"])');
}
export function tdsForm(page: Page): Locator {
  return page.locator('main form:has(select[name="tdsSection"])');
}
export function declarationForm(page: Page): Locator {
  return page.locator('main form:has(input[name="goodsCarriageConfirmed"])');
}
export function deleteForm(page: Page): Locator {
  return page.locator('main form').filter({ hasText: 'Refused while any purchase order references this vendor.' });
}

export function saveVendorButton(page: Page): Locator {
  return detailsForm(page).getByRole('button', { name: 'Save vendor', exact: true });
}

export { bug, isOpen };

// ------------------------------------------------------------- orders ------

export { orderIn, L2, L3 };

/** An approved order to a vendor (the plan's `po:L23` approved), raised by proc and approved by finance. */
export async function approvedL23(tenant: Tenant, vendorId: string): Promise<PoRef> {
  return orderIn(tenant, 'approved', { vendorId, lines: [L2, L3] });
}

export { financialYear, gstin, isoDate, pan, todayIST, uniqueCode, uniqueName };
export type { Role };
