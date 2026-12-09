import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { expectStatus, request, type Api, type ApiResponse, type Method, type RequestOptions } from '../support/api';
import { db, sqlFixture, orderVersion, companyVersion, taxSetupVersion } from '../support/db';
import { isOpen } from '../support/known-bugs';
import { COOKIE, DB_NAME, ORIGIN, RUN, type AppName } from '../support/env';
import { gstin, isoDate, pan, todayIST } from '../support/ids';
import { addressFor } from '../auth/_helpers';
import { PROVISION_WAIT_MS, inviteStaff, portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';

/**
 * Helpers for T-SEC part c (253 ... 287): authentication, sessions, invites, offboarding.
 *
 * Three worlds, each provisioned on first use by the worker that needs it (found again by legal name when
 * a worker restarts), so that no test of this part disables, suspends, re-grants or re-chains a tenant any
 * other part relies on, and no test spends the pooled `security` tenant's invitation budget (50 minted,
 * 30 redeemed per tenant per hour):
 *
 * - the READ world (`readWorld`): nothing in it is ever disabled or re-granted. admin, proc, engineer and a
 *   login holding no role, a vendor-portal and a client-portal login, project X (with a BOQ line, the
 *   engineer NOT on its team) and project Y (the engineer on its team).
 * - the MUT world (`mutWorld`): the one where people are invited, redeemed, expired and disabled.
 * - tenants of a test's own (`freshTenant`): suspension, the admin's own grants, an approval chain.
 */

/** The web app's server credential: the compose file's local literal. */
export const SERVER_KEY = process.env['E2E_WEB_SERVER_KEY'] ?? 'web_server_local_dev';

/** Provisioning a world, on top of the test's own time. */
export const WORLD_MS = PROVISION_WAIT_MS + 240_000;

export const ENTITLEMENTS = '/api/v1/identity/me/entitlements';
export const INVITES = '/api/v1/identity/invites';
export const ACCEPT = '/invite/v1/accept';
export const OPERATOR = 'ops@construct-o-genie.example';

// ---------------------------------------------------------------- calls --

let seq = 0;

/** A browser address of this test's own: the auth module's draw from the benchmarking block (`198.18.0.0/15`). */
export function nextAddress(): string {
  seq += 1;
  return addressFor('T-SEC-C', seq);
}

export function addressHeaders(address: string): Record<string, string> {
  return { 'x-cog-browser-address': address, 'x-cog-server-key': SERVER_KEY };
}

/** The API as one credential (or none), every call carrying this address and the server key. */
export function apiAt(cred: string | null, address: string): Api {
  const headers = addressHeaders(address);
  const merged = (o?: RequestOptions): RequestOptions => ({ ...o, headers: { ...headers, ...o?.headers } });
  return {
    credential: cred,
    get: <T = unknown>(path: string, o?: RequestOptions) => request<T>(cred, 'GET', path, undefined, merged(o)),
    post: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(cred, 'POST', path, body, merged(o)),
    put: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(cred, 'PUT', path, body, merged(o)),
    patch: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(cred, 'PATCH', path, body, merged(o)),
    del: <T = unknown>(path: string, o?: RequestOptions) => request<T>(cred, 'DELETE', path, undefined, merged(o)),
  };
}

/**
 * The API as a credential for a setup call: from an address of its own, with the server key, like the tests'
 * calls. (`provisionTenant`, `portalLogin` and `inviteStaff`'s callers in `support/tenants.ts` call the bare
 * `api()`, which carries no address: they cannot be changed from here, so their calls share the runner's bucket.)
 */
export const setup = (cred: string): Api => apiAt(cred, nextAddress());

export interface Cx {
  readonly address: string;
  /** The API as this credential, from this test's own address. */
  as: (cred: string | null) => Api;
}

/** One per test: its own rate-limit bucket. */
export function cx(address = nextAddress()): Cx {
  return { address, as: (cred) => apiAt(cred, address) };
}

/** Send a request with arbitrary headers (a malformed `Authorization`, say) from this address. */
export function rawAt(address: string, method: Method, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<ApiResponse> {
  return request(null, method, path, body, { headers: { ...addressHeaders(address), ...headers } });
}

interface ErrorBody {
  readonly code?: string;
  readonly message?: string;
}

/** A refusal, whole: the status, the code and the message, word for word. */
export function expectRefusal(res: ApiResponse, status: number, code: string, message: string | RegExp, what = 'the refusal'): void {
  const body = res.body as ErrorBody | null;
  expect(res.status, `${what}: status (${res.text.slice(0, 200)})`).toBe(status);
  expect(body?.code, `${what}: code`).toBe(code);
  if (typeof message === 'string') expect(body?.message, `${what}: message`).toBe(message);
  else expect(body?.message, `${what}: message`).toMatch(message);
}

/** What the contract answers a credential that identifies nobody (`SAFE_MESSAGES.AUTH_INVALID`). */
export const NOBODY = { status: 401, code: 'AUTH_INVALID', message: 'Those credentials are not valid.' } as const;
/** What it answers a request carrying no credential at all (`SAFE_MESSAGES.AUTH_REQUIRED`). */
export const NO_CREDENTIAL = { status: 401, code: 'AUTH_REQUIRED', message: 'Authentication is required.' } as const;

/**
 * THE expected refusal for "a bearer that identifies nobody" (an address no principal holds, a malformed or
 * unknown token, a verified identity with no principal): one function, so a correct fix turns every row that
 * uses it green together (CF-RG-47).
 */
export function expectNobody(res: ApiResponse, what = 'a bearer that identifies nobody'): void {
  // while CF-RG-47 is open the tenant middleware answers 403 TENANT_NOT_RESOLVED, so a fix of another bug alone
  // (RPT-A-1, RPT-C-1, RPT-B-2) keeps its row green
  if (isOpen('CF-RG-47')) expectRefusal(res, 403, 'TENANT_NOT_RESOLVED', 'No organisation could be determined for this request.', what);
  else expectRefusal(res, NOBODY.status, NOBODY.code, NOBODY.message, what);
}

/** The same case on the platform console, which answers through `platform.ts` and not the tenant middleware. */
export function expectNobodyOnPlatform(res: ApiResponse, what = 'a bearer that identifies nobody, on the platform console'): void {
  if (isOpen('CF-RG-47')) expectRefusal(res, 403, 'FORBIDDEN', 'This is the platform console.', what);
  else expectRefusal(res, NOBODY.status, NOBODY.code, NOBODY.message, what);
}

const benchmarkBuckets: { set: Set<string> | null } = { set: null };

/** Every address bucket this suite's own addresses (198.18.0.0/15, RFC 2544) can map to. */
function benchmarkAddressBuckets(): Set<string> {
  if (benchmarkBuckets.set === null) {
    const all = new Set<string>();
    for (const b of [18, 19]) {
      for (let c = 0; c < 256; c += 1) {
        for (let d = 0; d < 256; d += 1) {
          all.add(`sign-in:address:${createHash('sha256').update(`198.${String(b)}.${String(c)}.${String(d)}`, 'utf8').digest('hex').slice(0, 32)}`);
        }
      }
    }
    benchmarkBuckets.set = all;
  }
  return benchmarkBuckets.set;
}

/** Hits per non-benchmark address bucket in the window `now()` falls in. */
async function realAddressWindow(): Promise<Map<string, number>> {
  const rows = await db.many(
    `SELECT bucket, sum(hits)::int AS hits FROM identity.rate_windows
      WHERE bucket LIKE 'sign-in:address:%' AND window_start = to_timestamp(floor(extract(epoch FROM clock_timestamp()) / 900) * 900) GROUP BY bucket`,
  );
  const ours = benchmarkAddressBuckets();
  return new Map(rows.filter((r) => !ours.has(String(r['bucket']))).map((r) => [String(r['bucket']), Number(r['hits'])]));
}

let runnerMade: Promise<string> | null = null;

/**
 * The bucket of the runner's own address (the socket peer of every call that names no browser), found once per
 * worker: one failing call that names no browser is made, and the one non-benchmark address bucket that rises is
 * it. That spends one failure of the runner's 50 per worker, and is retried (at most 3 probes) when another
 * test's bare failure rises a second bucket at the same moment.
 */
export function runnerBucket(): Promise<string> {
  runnerMade ??= (async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await realAddressWindow();
      await request(null, 'GET', '/api/v1/shell/counts', undefined, { headers: { authorization: `Bearer runner-probe-${RUN}-${String(attempt)}@x.example` } });
      const after = await realAddressWindow();
      const rose = [...after].filter(([bucket, hits]) => hits > (before.get(bucket) ?? 0)).map(([bucket]) => bucket);
      if (rose.length === 1 && rose[0] !== undefined) return rose[0];
    }
    throw new Error('could not tell which address bucket is the runner address: a second bucket rose beside it in all 3 probes');
  })();
  return runnerMade;
}

/**
 * Failures in the runner's own bucket in the current 15-minute window.
 *
 * LIMITATION: other tests fail from the runner's address on purpose (`admin/platform.api.spec.ts` T-ADM-010 sends two
 * unknown-tenant bearers with no browser address), so in a full run this bucket can rise during a test for a reason
 * that is not the test's. The check built on it compares two reads a few milliseconds apart and asserts the bucket
 * did not rise (`<= 0`): pruning at a window edge can only lower it, and a rise by that other test inside the gap
 * is the one case this cannot tell apart. The row's own-bucket asserts (+1 / +3 in the browser's bucket) are what
 * prove where the failure was charged; this one proves it was not charged twice.
 */
export async function runnerHits(): Promise<number> {
  return Number(
    await db.value(
      `SELECT coalesce(sum(hits), 0)::int FROM identity.rate_windows
        WHERE bucket = $1 AND window_start = to_timestamp(floor(extract(epoch FROM clock_timestamp()) / 900) * 900)`,
      [await runnerBucket()],
    ),
  );
}

/** Failures ever counted against one sign-in bucket (every window: the bucket is this test's own). */
export async function bucketTotal(bucket: string): Promise<number> {
  return Number(await db.value(`SELECT coalesce(sum(hits), 0)::int FROM identity.rate_windows WHERE bucket = $1`, [bucket]));
}

/** Extend the running test's timeout by the worst-case wait for provisioning. */
export function withWorldTime(): void {
  const info = test.info();
  info.setTimeout(info.timeout + WORLD_MS);
}

// ---------------------------------------------------------------- the repo --

const ROOT = process.cwd();
export const readSource = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

// ---------------------------------------------------------------- people --

export function userOf(tenant: Tenant, role: Role): string {
  const e = tenant.users[role];
  if (e === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return e;
}

export async function principalId(tenantId: string, email: string): Promise<string> {
  return String(await db.value(`SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenantId, email]));
}

export async function principalRow(tenantId: string, email: string) {
  return db.maybe(`SELECT id::text AS id, kind, roles, disabled_at FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenantId, email]);
}

export function tokenOf(url: string): string {
  const t = new URL(url).searchParams.get('invite');
  if (t === null) throw new Error(`invite URL carries no token: ${url}`);
  return t;
}

export interface Minted {
  readonly email: string;
  readonly kind: string;
  readonly url: string;
  readonly expiresAt: string;
}

/** A staff login with these roles in the tenant: invited by its admin and redeemed by the invitee. */
export async function inviteStaffLogin(tenant: Tenant, email: string, roles: readonly string[]): Promise<string> {
  await inviteStaff(setup(userOf(tenant, 'admin')), email, roles, email);
  return email;
}

/** Disable a login. No route does (RPT-C-4), so: the row. */
export async function disablePrincipal(tenantId: string, email: string): Promise<void> {
  await sqlFixture(
    'no route, screen or job disables a principal (report C-4)',
    tenantId,
    `UPDATE identity.principals SET disabled_at = now() WHERE tenant_id = $1 AND email = $2`,
    [email],
  );
  expect(await db.value(`SELECT disabled_at IS NOT NULL FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenantId, email])).toBe(true);
}

// ---------------------------------------------------------------- records --

export const RS = (rupees: number): string => String(BigInt(rupees) * 100n);

export async function makeProject(admin: Api, code: string, name: string): Promise<{ id: string; code: string; name: string }> {
  const made = expectStatus(
    await admin.post<{ id: string }>('/api/v1/projects', { code, name, clientName: 'Anuvanshik Lifesciences Private Limited', originalValue: RS(5_000_000) }),
    201,
    `create project ${code}`,
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(made.id);
  return { id: made.id, code, name };
}

export async function makeVendor(proc: Api, code: string): Promise<{ id: string; name: string }> {
  const name = `Prakashvahini Electricals ${code}`;
  const made = expectStatus(
    await proc.post<{ id: string }>('/api/v1/purchase-orders/vendors', { name, code, gstin: gstin(`${code}:${RUN}`), pan: pan(`${code}:${RUN}`) }),
    201,
    `create vendor ${code}`,
  );
  return { id: made.id, name };
}

const PO_LINE = { description: 'Gypsum false ceiling, 12.5 mm board', hsnSac: '6809', quantityWhole: 100, quantityMillionths: 0, unitRate: RS(850), gstRate: 1800 } as const;

export type PoState = 'draft' | 'pending' | 'approved';

/** A purchase order raised by procurement, submitted, and (for `approved`) approved by finance. */
export async function makePo(
  tenant: Tenant,
  vendorId: string,
  projectId: string,
  state: PoState = 'approved',
  approver: string = userOf(tenant, 'finance'),
): Promise<{ id: string; number: string }> {
  const proc = setup(userOf(tenant, 'proc'));
  const created = expectStatus(
    await proc.post<{ id: string; number: string; version: number }>('/api/v1/purchase-orders', { vendorId, projectId, lines: [{ ...PO_LINE }] }),
    201,
    'raise a purchase order',
  );
  if (state !== 'draft') expectStatus(await proc.post(`/api/v1/purchase-orders/${created.id}/submit`, { expectedVersion: created.version }), [200, 201], 'submit the purchase order');
  if (state === 'approved') expectStatus(await setup(approver).post(`/api/v1/purchase-orders/${created.id}/approve`, { expectedVersion: await orderVersion(created.id) }), [200, 201], 'approve the purchase order');
  return { id: created.id, number: created.number };
}

const BOQ_LINE = { section: 'Partitions', itemNo: 1, description: 'Gypsum partition, 12.5 mm both sides', uom: 'sqm', quantityWhole: 10, quantityMillionths: 0, rate: '125000' } as const;

export async function addBoqLine(admin: Api, projectId: string): Promise<{ id: string; version: number }> {
  const res = expectStatus(await admin.post<{ items: Array<{ id: string; version: number }> }>(`/api/v1/projects/${projectId}/boq`, { lines: [BOQ_LINE] }), 201, 'add a BOQ line');
  const item = res.items[0];
  if (item === undefined) throw new Error('the BOQ line came back empty');
  return item;
}

// ---------------------------------------------------------------- worlds --

const slot = (): string => `p${process.env['TEST_PARALLEL_INDEX'] ?? '0'}`;

const tenants = new Map<string, Promise<Tenant>>();

/**
 * A tenant by label: provisioned once per process and, after a worker restart, found again by the legal name
 * `provisionTenant` derives from the label and RUN, its missing logins made.
 */
function labelled(label: string, roles: readonly Role[]): Promise<Tenant> {
  let made = tenants.get(label);
  if (made === undefined) {
    made = (async () => {
      const legalName = `${label} Interiors Private Limited · ${RUN}`;
      const found = await db.maybe(`SELECT id::text AS id, slug FROM tenancy.tenants WHERE legal_name = $1`, [legalName]);
      if (found === undefined) return provisionTenant(label, roles);
      const slug = String(found['slug']);
      const users: Partial<Record<Role, string>> = {};
      for (const role of roles) users[role] = `${role}.${slug}@regress.example`;
      const tenant: Tenant = { id: String(found['id']), slug, name: legalName, users };
      for (const role of roles) {
        if (role === 'admin') continue;
        const email = userOf(tenant, role);
        if ((await principalRow(tenant.id, email)) === undefined) await inviteStaff(setup(userOf(tenant, 'admin')), email, role === 'zero' ? [] : [role], `${role} ${slug}`);
      }
      return tenant;
    })();
    tenants.set(label, made);
  }
  return made;
}

export interface ReadWorld {
  readonly tenant: Tenant;
  readonly admin: string;
  readonly engineer: string;
  readonly engineerId: string;
  readonly projectX: { id: string; code: string; name: string };
  readonly projectY: { id: string; code: string; name: string };
  readonly boqLine: { id: string; version: number };
  /** A tax invoice on project X (raised by the accountant): what the engineer, who is not on X, must not read. */
  readonly invoice: { id: string; description: string };
  readonly vendor: { email: string; principalId: string; vendorId: string; name: string };
  readonly client: { email: string; principalId: string; projectId: string; name: string };
}

let readMade: Promise<ReadWorld> | null = null;

export function readWorld(): Promise<ReadWorld> {
  if (readMade === null) withWorldTime();
  readMade ??= (async () => {
    const tenant = await labelled(`sec c read ${slot()}`, ['admin', 'proc', 'engineer', 'accountant', 'zero']);
    const admin = setup(userOf(tenant, 'admin'));
    const proc = setup(userOf(tenant, 'proc'));
    const accountant = setup(userOf(tenant, 'accountant'));
    const find = (code: string) => db.maybe(`SELECT id::text AS id, name FROM projects.projects WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
    const project = async (code: string, name: string) => {
      const row = await find(code);
      return row === undefined ? makeProject(admin, code, name) : { id: String(row['id']), code, name: String(row['name']) };
    };
    const projectX = await project(`SECC-X-${slot().toUpperCase()}`, `Indiranagar studio fit-out X ${slot()}`);
    const projectY = await project(`SECC-Y-${slot().toUpperCase()}`, `Whitefield lab interiors Y ${slot()}`);

    // X holds one BOQ line, found or made
    let line = await db.maybe(`SELECT id::text AS id, version FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2 AND item_no = '1'`, [tenant.id, projectX.id]);
    const boqLine = line === undefined ? await addBoqLine(admin, projectX.id) : { id: String(line['id']), version: Number(line['version']) };
    line = undefined;

    // X holds one client invoice, found or made
    const invoiceDescription = `Stage 1 billing, ${projectX.code}`;
    const irow = await db.maybe(`SELECT id::text AS id FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2`, [tenant.id, invoiceDescription]);
    if (irow === undefined) {
      // a tax invoice reads the organisation's registration and the provisional values (as part a's `main` world does)
      const own = `${tenant.slug}:company`;
      expectStatus(
        await admin.put('/api/v1/settings/company', {
          expectedVersion: await companyVersion(tenant.id),
          gstin: gstin(own, '29'),
          pan: pan(own),
          tan: 'BLRS12345A',
          address: '4th Floor, Koramangala Industrial Layout, Bengaluru 560095',
          phone: '+91 80 4000 1234',
          email: `accounts@${tenant.slug}.example`,
        }),
        [200, 204],
        'save the company registration',
      );
      expectStatus(await admin.put('/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: false }), [200, 204], 'answer the tax set-up');
      expectStatus(await admin.post('/api/v1/settings/tax/statutory-values'), [200, 201, 204], 'load the provisional statutory values');
      expectStatus(
        await accountant.post('/api/v1/money/client-invoices', {
          projectId: projectX.id,
          invoiceDate: todayIST(),
          expectedOn: isoDate(30),
          certifiedOn: todayIST(),
          description: invoiceDescription,
          taxableAmount: RS(100_000),
          placeOfSupply: '29',
          clientGstin: gstin(`${tenant.slug}:client`, '29'),
        }, { idempotencyKey: `secc-inv-${tenant.slug}` }),
        [200, 201],
        'raise the invoice on project X',
      );
    }
    const invoice = { id: String(await db.value(`SELECT id::text FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2`, [tenant.id, invoiceDescription])), description: invoiceDescription };

    // the engineer is on Y's team and not on X's
    const engineerId = await principalId(tenant.id, userOf(tenant, 'engineer'));
    const onY = await db.maybe(`SELECT 1 AS x FROM projects.project_members WHERE tenant_id = $1 AND project_id = $2 AND principal_id = $3`, [tenant.id, projectY.id, engineerId]);
    if (onY === undefined) expectStatus(await admin.post(`/api/v1/projects/${projectY.id}/team`, { principalId: engineerId, designation: 'Site engineer' }), 201, 'put the engineer on Y');
    // the project helpers put every scoped login on a project they make (ADR-0018): T-SEC-286 needs the engineer off X
    const onX = await db.maybe(`SELECT 1 AS x FROM projects.project_members WHERE tenant_id = $1 AND project_id = $2 AND principal_id = $3`, [tenant.id, projectX.id, engineerId]);
    if (onX !== undefined) expectStatus(await admin.del(`/api/v1/projects/${projectX.id}/team/${engineerId}`), [200, 204], 'take the engineer off X');

    // the vendor-portal and client-portal logins
    const vendorCode = `SECC-V-${slot().toUpperCase()}`;
    const vrow = await db.maybe(`SELECT id::text AS id, name FROM procurement.vendors WHERE tenant_id = $1 AND code = $2`, [tenant.id, vendorCode]);
    const vendor = vrow === undefined ? await makeVendor(proc, vendorCode) : { id: String(vrow['id']), name: String(vrow['name']) };
    const vendorEmail = `vendor.sec.c.vendor.${tenant.slug}@regress.example`;
    const vp = await principalRow(tenant.id, vendorEmail);
    const vendorLogin = vp === undefined ? await portalLogin(tenant, 'vendor', vendor.id, 'sec c vendor') : { email: vendorEmail, principalId: String(vp['id']) };
    const clientEmail = `client.sec.c.client.${tenant.slug}@regress.example`;
    const cp = await principalRow(tenant.id, clientEmail);
    const clientLogin = cp === undefined ? await portalLogin(tenant, 'client', projectX.id, 'sec c client') : { email: clientEmail, principalId: String(cp['id']) };

    return {
      tenant,
      admin: userOf(tenant, 'admin'),
      engineer: userOf(tenant, 'engineer'),
      engineerId,
      projectX,
      projectY,
      boqLine,
      invoice,
      vendor: { email: vendorLogin.email, principalId: vendorLogin.principalId, vendorId: vendor.id, name: vendor.name },
      client: { email: clientLogin.email, principalId: clientLogin.principalId, projectId: projectX.id, name: projectX.name },
    };
  })();
  return readMade;
}

/** The tenant where people are invited, redeemed, expired and disabled: admin, proc and finance. */
export function mutWorld(): Promise<Tenant> {
  if (!tenants.has(`sec c mut ${slot()}`)) withWorldTime();
  return labelled(`sec c mut ${slot()}`, ['admin', 'director', 'proc', 'finance']);
}

// ---------------------------------------------------------------- the browser --

/** The session cookie of an app: its name, or the name behind a `__Host-` prefix. */
export async function sessionCookie(context: BrowserContext, app: AppName) {
  const all = await context.cookies(ORIGIN[app]);
  return all.find((c) => c.name === COOKIE[app]);
}

/** What a cookie value carries: Next percent-encodes it. */
export const decoded = (value: string): string => decodeURIComponent(value);

/** Put a cookie of an app on a context, as a hand (or a thief) would. */
export async function putCookie(context: BrowserContext, app: AppName, value: string, name = COOKIE[app]): Promise<void> {
  const url = new URL(ORIGIN[app]);
  // a `__Host-` cookie is refused unless it is Secure
  await context.addCookies([{ name, value, domain: url.hostname, path: '/', httpOnly: true, sameSite: 'Strict', secure: name.startsWith('__Host-') }]);
}

/**
 * What only a signed-in page draws, per app (never the loading skeleton, which carries the same h1).
 * web: Today's greeting; vendor portal: its order count; client portal: its project count; console: "New organisation".
 */
export function signedInMarker(page: Page, app: AppName) {
  switch (app) {
    case 'web':
      return page.getByRole('heading', { level: 1 }).filter({ hasText: /^Good (morning|afternoon|evening)/ }).first();
    case 'vendor-portal':
    case 'client-portal':
      return page.locator('div.pgh p.ps').first();
    case 'admin':
      return page.getByRole('link', { name: 'New organisation' });
  }
}

/** The page is the signed-in one, at the app's root. */
export async function expectSignedInAt(page: Page, app: AppName): Promise<void> {
  await expect(signedInMarker(page, app)).toBeVisible();
  await expect(page).toHaveURL(`${ORIGIN[app]}/`);
}

/** The page sent the browser to the app's sign-in. */
export async function expectSentToSignIn(page: Page, app: AppName): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`^${ORIGIN[app].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/sign-in`));
  await expect(signedInMarker(page, app)).toHaveCount(0);
}


// ---------------------------------------------------------------- altApi --

const run = promisify(execFile);
const COMPOSE_ENV = (): NodeJS.ProcessEnv => ({
  ...process.env,
  // both files, or compose reads the five review services as dev ones (docker-compose.review.yml, scripts/review.mjs)
  COMPOSE_FILE: ['docker-compose.yml', 'docker-compose.review.yml'].join(delimiter),
  POSTGRES_DB: DB_NAME,
});

async function docker(args: readonly string[], allowFailure = false, extraEnv: Readonly<Record<string, string>> = {}): Promise<string> {
  try {
    const { stdout, stderr } = await run('docker', [...args], { cwd: process.cwd(), env: { ...COMPOSE_ENV(), ...extraEnv }, maxBuffer: 16 * 1024 * 1024 });
    return `${stdout}${stderr}`;
  } catch (e) {
    if (allowFailure) return '';
    throw e;
  }
}

export const ALT_API_PORT = 4090;

export type AltOutcome =
  | { readonly kind: 'exited'; readonly code: number; readonly logs: string }
  | { readonly kind: 'up'; readonly logs: string };

export interface AltApi {
  /** Wait for the container to exit, or to answer `/healthz`, whichever comes first. */
  outcome: (waitMs: number) => Promise<AltOutcome>;
  /** Stop and remove it. Always called, in a `finally`. */
  stop: () => Promise<void>;
}

/**
 * A one-off container of the review runtime API image on port 4090 with environment overrides (plan line ~46):
 * `docker compose run -d --no-deps -p 127.0.0.1:4090:4000 -e KEY=VALUE … api`, with `COMPOSE_FILE` naming both compose files.
 *
 * Plan deviation: no `--rm`. With it the container is removed the moment it exits, and a boot that is refused
 * exits at once, so its exit code and its log (the two things the rows assert) would be gone before they are read.
 * `stop()` removes it instead (`docker rm -f`), by the fixed name given here.
 */
export async function altApi(env: Readonly<Record<string, string>>, label: string): Promise<AltApi> {
  const name = `cog-altapi-${label}-${RUN}`;
  // leftovers of an aborted run: this helper's own names only (`cog-altapi-*`)
  const leftovers = (await docker(['ps', '-aq', '--filter', 'name=cog-altapi-'], true)).split(/\s+/).filter((id) => id !== '');
  if (leftovers.length > 0) await docker(['rm', '-f', ...leftovers], true);
  const args = ['compose', 'run', '-d', '--no-deps', '--name', name, '-p', `127.0.0.1:${String(ALT_API_PORT)}:4000`];
  // each setting by NAME only: `-e KEY` takes its value from the docker process's own environment, so a value
  // (a database URL with its password) never appears on a command line
  for (const k of Object.keys(env)) args.push('-e', k);
  args.push('api');
  try {
    await docker(args, false, env);
  } catch (e) {
    // a start that failed half way may still have created the container
    await docker(['rm', '-f', name], true);
    throw e;
  }
  const stop = async (): Promise<void> => {
    await docker(['stop', name], true);
    await docker(['rm', '-f', name], true);
  };
  const logs = async (): Promise<string> => docker(['logs', name], true);
  const outcome = async (waitMs: number): Promise<AltOutcome> => {
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
      const state = (await docker(['inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', name], true)).trim();
      const [status, code] = state.split(' ');
      if (status === 'exited' || status === 'dead') return { kind: 'exited', code: Number(code), logs: await logs() };
      const up = await fetch(`http://localhost:${String(ALT_API_PORT)}/healthz`).then((r) => r.ok, () => false);
      if (up) return { kind: 'up', logs: await logs() };
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`the one-off API "${name}" neither exited nor answered /healthz in ${String(waitMs)} ms; log:
${(await logs()).slice(-1500)}`);
  };
  return { outcome, stop };
}
