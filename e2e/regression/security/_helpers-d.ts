import { expect, type Page, type PlaywrightTestArgs, type PlaywrightTestOptions, type PlaywrightWorkerArgs, type PlaywrightWorkerOptions, type TestType } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { request, expectStatus, type ApiResponse, type Method, type RequestOptions, acceptOrder } from '../support/api';
import { api } from '../support/api';
import { db, grantsVersion, orderVersion, vendorVersion, companyVersion, taxSetupVersion } from '../support/db';
import { API, RUN, sessionFor, type AppName } from '../support/env';
import { bug } from '../support/known-bugs';
import { test as base } from '../support/fixtures';
import { gstin, isoDate, pan, todayIST } from '../support/ids';
import { PROVISION_WAIT_MS, inviteStaff, portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { SERVER_KEY, shared, WORLD_MS } from './_helpers-b';
import { pastPaymentChain, pastReview } from '../support/decisions';

/**
 * Helpers for T-SEC part d (288-527): limits, idempotency, commit-on-4xx, headers, the audit trail, money.
 *
 * What every spec of part d shares:
 *
 * - `d` — the test's context: this worker's own tenant (every default role, a zero-role login, the custom role
 *   `doc_deleter`, a vendor-portal login with its vendor and a client-portal login), the API called with the
 *   rate-limit hygiene of plan lines 52-68 (its own `x-cog-browser-address` and the server key on every call, so a
 *   refusal is counted in this test's own bucket and never in the runner's), and the builders for a fresh record.
 * - The builders use the role the plan names for the route (plan lines 106-300), not the most powerful login, so
 *   a fixed branch is still reachable once RPT-B-1 (no route checks a role) is closed.
 *
 * Plan deviation (every row): the plan says `tenantFor`, the module's pooled tenant. That tenant is shared by
 * parts a to d, which run in parallel; custom roles are created once per tenant and the audit rows read the whole
 * tenant's trail. So each worker has one tenant of its own for part d, built once and cached for worker restarts.
 */

export type Obj = Record<string, unknown>;
export type Who = Role | 'docDeleter';

export { SERVER_KEY };
export const OK = [200, 201, 202, 204] as const;
export const isOk = (status: number): boolean => status >= 200 && status < 300;

/** Paise on the wire for a whole number of rupees. */
export const RS = (rupees: number): string => String(BigInt(rupees) * 100n);

// ------------------------------------------------------------------ the world --

interface DWorld {
  readonly version: string;
  readonly tenant: Tenant;
  readonly docDeleter: string;
  /** A second site login, for "the same key, two principals". */
  readonly site2: string;
  readonly vendorId: string;
  readonly vendorLogin: string;
  readonly vendorLoginId: string;
  readonly vendorCode: string;
  readonly clientLogin: string;
  readonly clientLoginId: string;
  /** A vendor login that exists only to be linked to and unlinked from vendors. */
  readonly linkLoginId: string;
}

const WORLD_VERSION = 'd3';
const workerIndex = (): number => Number(process.env['TEST_PARALLEL_INDEX'] ?? process.env['TEST_WORKER_INDEX'] ?? '0');

let counter = 0;
const nextAddress = (): string => {
  counter += 1;
  return `198.18.${String(160 + (workerIndex() % 40))}.${String((counter % 250) + 1)}`;
};

export function hygiene(address: string): Record<string, string> {
  return { 'x-cog-browser-address': address, 'x-cog-server-key': SERVER_KEY };
}

/**
 * Fail fast when the server key is not the API's: with a wrong key the API files every call under the runner's own
 * address, where the whole run shares one bucket of 50 sign-in failures. One call with an unknown bearer and this
 * address must add exactly one hit to the sign-in bucket of THIS address (`sign-in:address:<sha256(address)[:32]>`).
 *
 * Plan deviation: `_helpers-b.expectOwnBucket` uses one ghost identity per run, whose bucket holds 10 failures per 15
 * minutes; every worker restart after a failing test spends one, so a red run locks its own next run out. This
 * variant uses a ghost of its own on every call.
 */
export async function expectOwnBucket(address: string): Promise<void> {
  const bucket = `sign-in:address:${createHash('sha256').update(address, 'utf8').digest('hex').slice(0, 32)}`;
  const hits = async (): Promise<number> => Number(await db.value(`SELECT coalesce(sum(hits), 0)::int FROM identity.rate_windows WHERE bucket = $1`, [bucket]));
  const before = await hits();
  const res = await request(`ghost-${RUN}-${randomUUID().slice(0, 8)}@x.example`, 'GET', '/api/v1/projects', undefined, { headers: hygiene(address) });
  // CF-RG-47: the contract answers a credential that identifies nobody 401 AUTH_INVALID (errors.ts); the API answers 403 TENANT_NOT_RESOLVED
  await bug('CF-RG-47', {
    symptom: async () => {
      expect(res.status, 'an unknown bearer is refused').toBe(403);
      expect(res.body).toMatchObject({ code: 'TENANT_NOT_RESOLVED' });
    },
    fixed: async () => {
      expect(res.status, 'an unknown bearer is refused').toBe(401);
      expect(res.body).toMatchObject({ code: 'AUTH_INVALID' });
    },
  });
  expect((await hits()) - before, `the refused call is counted against ${address}'s own sign-in bucket (a wrong E2E_WEB_SERVER_KEY would file it under the runner's address)`).toBe(1);
}

async function build(): Promise<DWorld> {
  const address = `198.18.${String(200 + (workerIndex() % 40))}.${String(1 + (Date.now() % 200))}`;
  const roles: readonly Role[] = ['admin', 'director', 'finance', 'accountant', 'proc', 'manager', 'site', 'engineer', 'designer', 'sales', 'zero'];
  const tenant = await provisionTenant(`sec d w${String(workerIndex())}`, roles);
  const adminEmail = tenant.users.admin ?? '';
  const asAdmin = (method: Method, path: string, body?: unknown) => request(adminEmail, method, path, body, { headers: hygiene(address) });
  // doc-deleter: documents + delete_document (no default role holds delete_document). A role key is lowercase letters, digits and underscores.
  expectStatus(await asAdmin('POST', '/api/v1/identity/roles', { key: 'doc_deleter', label: 'Document deleter' }), [200, 201], 'create role doc_deleter');
  expectStatus(await asAdmin('PUT', '/api/v1/identity/roles/doc_deleter/grants', { modules: ['documents'], actions: ['delete_document', 'see_all_projects'], expectedGrantsVersion: await grantsVersion(tenant.id, 'doc_deleter') }), [200, 204], 'grant doc_deleter');
  const adminApi = api(adminEmail);
  const docDeleter = await inviteStaff(adminApi, `docdeleter.${tenant.slug}@regress.example`, ['doc_deleter'], 'Document deleter');
  const site2 = await inviteStaff(adminApi, `site2.${tenant.slug}@regress.example`, ['site'], 'Second site login');
  // the registration a tax invoice and a payment read, then the answers and the provisional values
  const own = `${tenant.slug}:company`;
  expectStatus(
    await asAdmin('PUT', '/api/v1/settings/company', {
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
  expectStatus(await asAdmin('PUT', '/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: false }), [200, 204], 'answer the tax set-up');
  expectStatus(await asAdmin('POST', '/api/v1/settings/tax/statutory-values'), [200, 201, 204], 'load the provisional statutory values');
  const proc = tenant.users.proc ?? '';
  const code = `DV${RUN.slice(-6)}`.toUpperCase();
  const vendorSeed = `${tenant.slug}:vendor`;
  const vendor = expectStatus(
    await request<{ id: string }>(proc, 'POST', '/api/v1/purchase-orders/vendors', { name: `Lepankar Paints ${RUN}`, code, gstin: gstin(vendorSeed, '29', 'F'), pan: pan(vendorSeed, 'F') }, { headers: hygiene(address) }),
    201,
    'the worker vendor',
  );
  const vendorLogin = await portalLogin(tenant, 'vendor', vendor.id, 'Lepankar Paints vendor accounts');
  const project = expectStatus(
    await request<{ id: string }>(tenant.users.manager ?? '', 'POST', '/api/v1/projects', { code: `DC${RUN.slice(-6)}`.toUpperCase(), name: `Client login project ${RUN}`, clientName: 'Anuvanshik Lifesciences Private Limited', originalValue: RS(5_000_000) }, { headers: hygiene(address) }),
    201,
    'the client login project',
  );
  const clientLogin = await portalLogin(tenant, 'client', project.id, 'Anuvanshik client accounts');
  const linkVendor = expectStatus(
    await request<{ id: string }>(proc, 'POST', '/api/v1/purchase-orders/vendors', { name: `Link target ${RUN}`, code: `DL${RUN.slice(-6)}`.toUpperCase(), gstin: gstin(`${vendorSeed}:l`, '29', 'F'), pan: pan(`${vendorSeed}:l`, 'F') }, { headers: hygiene(address) }),
    201,
    'the link-target vendor',
  );
  const linkLogin = await portalLogin(tenant, 'vendor', linkVendor.id, 'Link target vendor accounts');
  return {
    version: WORLD_VERSION,
    tenant,
    docDeleter,
    site2,
    vendorId: vendor.id,
    vendorLogin: vendorLogin.email,
    vendorLoginId: vendorLogin.principalId,
    vendorCode: code,
    clientLogin: clientLogin.email,
    clientLoginId: clientLogin.principalId,
    linkLoginId: linkLogin.principalId,
  };
}

const worlds = new Map<number, Promise<DWorld>>();

function dWorld(): Promise<DWorld> {
  const idx = workerIndex();
  let w = worlds.get(idx);
  if (w === undefined) {
    w = (async () => {
      await expectOwnBucket(nextAddress());
      return shared<DWorld>(
        `dmain-${WORLD_VERSION}-${String(idx)}`,
        build,
        async (cached) => {
          if (cached.version !== WORLD_VERSION) return false;
          const found = await db.maybe(`SELECT id FROM tenancy.tenants WHERE id = $1`, [cached.tenant.id]);
          return found !== undefined;
        },
      );
    })();
    worlds.set(idx, w);
  }
  return w;
}

// ------------------------------------------------------------------ the context --

export interface Dsec {
  readonly tenant: Tenant;
  readonly world: DWorld;
  readonly testId: string;
  /** The address this test's calls come from. */
  readonly address: string;
  /** The credential of a role of this tenant. */
  cred(who: Who): string;
  /** The API, as `cred` (null for no credential), from this test's own address. */
  call<T = Obj>(cred: string | null, method: Method, path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>>;
  /** A setup call: must answer one of `expected`, else the test fails with the body. */
  must<T = Obj>(who: Who | string, method: Method, path: string, body: unknown, expected: number | readonly number[], what: string): Promise<T>;
  /** A name unique to this call, this test and this run. */
  name(base: string): string;
  /** A short code unique to this call, this test and this run. */
  code(prefix: string, max?: number): string;
  /** An idempotency key unique to this call. */
  key(label?: string): string;
  /** A role key (lowercase letters, digits, underscores) unique to this call. */
  roleKey(): string;
}

/** A context for one test over a world: its own address, names and codes. */
function contextFor(world: DWorld, testId: string): Dsec {
  const address = nextAddress();
  const headers = hygiene(address);
  let n = 0;
  const unique = (): string => `${testId.slice(-3)}${String((n += 1))}${RUN.slice(-6)}`;
  const d: Dsec = {
    tenant: world.tenant,
    world,
    testId,
    address,
    cred(who) {
      if (who === 'docDeleter') {
        if (world.docDeleter === '') throw new Error('this tenant has no document-deleter login');
        return world.docDeleter;
      }
      const c = world.tenant.users[who];
      if (c === undefined) throw new Error(`the tenant has no ${who} login`);
      return c;
    },
    call<T = Obj>(cred: string | null, method: Method, path: string, body?: unknown, options: RequestOptions = {}) {
      return request<T>(cred, method, path, body, { ...options, headers: { ...headers, ...options.headers } });
    },
    async must<T = Obj>(who: Who | string, method: Method, path: string, body: unknown, expected: number | readonly number[], what: string) {
      const credential = who.includes('@') ? who : d.cred(who as Who);
      return expectStatus(await d.call<T>(credential, method, path, body), expected, what);
    },
    name: (base) => `${base} · ${testId} · ${RUN} · ${unique()}`,
    code: (prefix, max = 24) => `${prefix}-${testId.slice(-3)}${RUN.slice(-5)}${String((n += 1))}`.toUpperCase().slice(0, max),
    key: (label = 'k') => `rg.${testId}.${label}.${RUN}.${String((n += 1))}`.replace(/[^A-Za-z0-9.:_-]/g, '-').slice(0, 100),
    roleKey: () => `r${testId.slice(-3)}${String((n += 1))}${RUN.slice(-6)}`.toLowerCase().replace(/[^a-z0-9]/g, ''),
  };
  return d;
}

export async function makeDsec(testId: string, setTimeout: (ms: number) => void, timeout: number): Promise<Dsec> {
  if (!worlds.has(workerIndex())) setTimeout(timeout + 2 * PROVISION_WAIT_MS + WORLD_MS);
  return contextFor(await dWorld(), testId);
}

/** The suite's `test`, with `d` (this worker's tenant) added. */
export const test: TestType<PlaywrightTestArgs & PlaywrightTestOptions & { d: Dsec; testId: string; asUser: (credential: string, app?: AppName, options?: { dead?: boolean }) => Promise<Page> }, PlaywrightWorkerArgs & PlaywrightWorkerOptions> = base.extend<{ d: Dsec }>({
  d: async ({ testId }, use, testInfo) => {
    await use(await makeDsec(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout));
  },
});
export { expect };

export interface OwnTenantOptions {
  /** Staff roles to create (proc and manager are always created). */
  readonly roles?: readonly Role[];
  /** Register the company, answer the tax questions and load the provisional statutory values (default true). */
  readonly registered?: boolean;
}

async function buildOwn(label: string, options: OwnTenantOptions): Promise<DWorld> {
  await expectOwnBucket(nextAddress());
  const roles = [...new Set<Role>([...(options.roles ?? ['admin', 'finance']), 'admin', 'proc', 'manager'])];
  const tenant = await provisionTenant(`sec d ${label}`, roles);
  const headers = hygiene(nextAddress());
  const adminEmail = tenant.users.admin ?? '';
  const asAdmin = (method: Method, path: string, body?: unknown) => request(adminEmail, method, path, body, { headers });
  if (options.registered !== false) {
    const own = `${tenant.slug}:company`;
    expectStatus(await asAdmin('PUT', '/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), gstin: gstin(own, '29'), pan: pan(own), tan: 'BLRS12345A', address: '4th Floor, Koramangala Industrial Layout, Bengaluru 560095', phone: '+91 80 4000 1234', email: `accounts@${tenant.slug}.example` }), [200, 204], 'company');
    expectStatus(await asAdmin('PUT', '/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: false }), [200, 204], 'tax set-up');
    expectStatus(await asAdmin('POST', '/api/v1/settings/tax/statutory-values'), [200, 201, 204], 'statutory values');
  }
  const proc = tenant.users.proc ?? '';
  const code = `DV${RUN.slice(-6)}`.toUpperCase();
  const vendorSeed = `${tenant.slug}:vendor`;
  const vendor = expectStatus(
    await request<{ id: string }>(proc, 'POST', '/api/v1/purchase-orders/vendors', { name: `Lepankar Paints ${RUN}`, code, gstin: gstin(vendorSeed, '29', 'F'), pan: pan(vendorSeed, 'F') }, { headers }),
    201,
    'the vendor',
  );
  const vendorLogin = await portalLogin(tenant, 'vendor', vendor.id, 'Lepankar Paints vendor accounts');
  return {
    version: WORLD_VERSION,
    tenant,
    docDeleter: '',
    site2: '',
    vendorId: vendor.id,
    vendorLogin: vendorLogin.email,
    vendorLoginId: vendorLogin.principalId,
    vendorCode: code,
    clientLogin: '',
    clientLoginId: '',
    linkLoginId: '',
  };
}

/** A tenant of this test's own (a date that jams a number series, a second tenant), set up so a payment can be made in it. */
export async function ownTenant(testId: string, setTimeout: (ms: number) => void, timeout: number, options: OwnTenantOptions = {}): Promise<Dsec> {
  setTimeout(timeout + 2 * PROVISION_WAIT_MS + 240_000);
  return contextFor(await buildOwn(testId.slice(-3), options), testId);
}

const sharedOwns = new Map<string, Promise<DWorld>>();

/** A tenant that several tests of one worker share, built once per process (settings that change a whole tenant, the operator's target). */
export async function sharedOwnTenant(name: string, testId: string, setTimeout: (ms: number) => void, timeout: number, options: OwnTenantOptions = {}): Promise<Dsec> {
  let w = sharedOwns.get(name);
  if (w === undefined) {
    setTimeout(timeout + 2 * PROVISION_WAIT_MS + 240_000);
    w = buildOwn(name, options);
    sharedOwns.set(name, w);
  }
  return contextFor(await w, testId);
}

// ------------------------------------------------------------------ DB watchers --

/** The hash of one row: any column changing changes it, a missing row reads `absent`. */
export async function rowHash(table: string, id: string): Promise<string> {
  const row = await db.maybe(`SELECT md5(to_jsonb(t)::text) AS h FROM ${table} t WHERE t.id = $1`, [id]);
  return row === undefined ? 'absent' : String(row['h']);
}

/** The hash of the named columns of one row. */
export async function colsHash(table: string, id: string, cols: readonly string[]): Promise<string> {
  const list = cols.map((c) => `t.${c}`).join(', ');
  const row = await db.maybe(`SELECT md5(row(${list})::text) AS h FROM ${table} t WHERE t.id = $1`, [id]);
  return row === undefined ? 'absent' : String(row['h']);
}

/** How many rows of the table hold the marker anywhere in them, in this tenant. */
export async function markerCount(table: string, tenantId: string, marker: string): Promise<string> {
  return String(await db.value<number>(`SELECT count(*)::int FROM ${table} t WHERE t.tenant_id = $1 AND position($2 in to_jsonb(t)::text) > 0`, [tenantId, marker]));
}

/** How many rows of the table have `column = value`. */
export async function countWhere(table: string, column: string, value: string): Promise<string> {
  return String(await db.value<number>(`SELECT count(*)::int FROM ${table} t WHERE t.${column}::text = $1`, [value]));
}

/** Hash of all rows with `column = value`, in a stable order, with their count. */
export async function setHash(table: string, column: string, value: string): Promise<string> {
  const row = await db.one(
    `SELECT md5(coalesce(string_agg(to_jsonb(t)::text, '|' ORDER BY to_jsonb(t)::text), '')) AS h, count(*)::int AS n FROM ${table} t WHERE t.${column}::text = $1`,
    [value],
  );
  return `${String(row['n'])}:${String(row['h'])}`;
}

/** The whole tenant's rows of a table, counted. */
export async function tenantCount(table: string, tenantId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM ${table} WHERE tenant_id = $1`, [tenantId]));
}

/** The tenant-keyed row (a table with one row per tenant), hashed. */
export async function tenantRowHash(table: string, tenantId: string): Promise<string> {
  const row = await db.maybe(`SELECT md5(to_jsonb(t)::text) AS h FROM ${table} t WHERE t.tenant_id = $1`, [tenantId]);
  return row === undefined ? 'absent' : String(row['h']);
}

let fingerprintTables: Promise<string[]> | null = null;

/**
 * A hash of every row the tenant holds in every tenant table (except the job tables, which the worker changes on its
 * own, and the idempotency claims): two reads that agree mean no write of any kind landed between them.
 */
export async function tenantFingerprint(tenantId: string): Promise<Record<string, string>> {
  fingerprintTables ??= db
    .many(
      `SELECT c.table_schema || '.' || c.table_name AS t
         FROM information_schema.columns c
         JOIN information_schema.tables x ON x.table_schema = c.table_schema AND x.table_name = c.table_name AND x.table_type = 'BASE TABLE'
        WHERE c.column_name = 'tenant_id' AND c.table_schema IN ('finance','identity','procurement','projects','siteops','tenancy','workflow')
          AND c.table_schema || '.' || c.table_name <> 'tenancy.idempotency_keys'
        ORDER BY 1`,
    )
    .then((rows) => rows.map((r) => String(r['t'])));
  const parts: Record<string, string> = {};
  for (const t of await fingerprintTables) {
    parts[t] = String(await db.value(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) || ':' || count(*)::text FROM ${t} x WHERE x.tenant_id = $1`, [tenantId]));
  }
  return parts;
}

/** The tables whose rows differ between two fingerprints. */
export function changedTables(before: Record<string, string>, after: Record<string, string>): string[] {
  return Object.keys(after).filter((t) => before[t] !== after[t]);
}

export async function principalId(d: Dsec, who: Who | string): Promise<string> {
  const email = who.includes('@') ? who : d.cred(who as Who);
  return String(await db.value('SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2', [d.tenant.id, email]));
}

/** The database's own clock, as an ISO string: the runner's clock is not the compose VM's. */
export async function dbNow(): Promise<string> {
  return String(await db.value(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`));
}

export const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

// ------------------------------------------------------------------ builders --

export const idOf = (o: Obj): string => String(o['id']);
export const versionOf = (o: Obj): number => Number(o['version']);

export interface VendorMade extends Obj {
  readonly id: string;
  readonly name: string;
  readonly code: string;
  readonly gstin: string;
  readonly pan: string;
}

export async function makeVendor(d: Dsec, as: Who = 'proc', pans: { holder?: 'C' | 'P' | 'F' | 'H' | 'A' | 'T' } = {}): Promise<VendorMade> {
  const seed = d.name('vendor');
  const holder = pans.holder ?? 'F';
  const body = { name: seed, code: d.code('VEN', 32), gstin: gstin(seed, '29', holder === 'C' || holder === 'P' || holder === 'F' ? holder : 'F'), pan: pan(seed, holder) };
  const made = await d.must<Obj & { id: string }>(as, 'POST', '/api/v1/purchase-orders/vendors', body, 201, 'create vendor');
  return { ...made, ...body, id: made.id } as VendorMade;
}

export interface ProjectMade extends Obj {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** A project: raised and moved by the project manager (the `projects` module). */
export async function makeProject(d: Dsec, state: 'lead' | 'won' | 'in_progress' | 'handed_over' | 'closed' = 'lead', extra: Obj = {}): Promise<ProjectMade> {
  const code = d.code('PRJ', 32);
  const name = d.name('Koramangala fit-out');
  const p = await d.must<Obj & { id: string }>('manager', 'POST', '/api/v1/projects', { code, name, clientName: 'Anuvanshik Lifesciences Private Limited', originalValue: RS(5_000_000), ...extra }, 201, 'create project');
  const path = ['lead', 'won', 'in_progress', 'handed_over', 'closed'];
  for (const s of path.slice(1, path.indexOf(state) + 1)) await d.must('manager', 'POST', `/api/v1/projects/${p.id}/state`, { state: s }, [200, 201], `project to ${s}`);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { ...p, id: p.id, code, name };
}

const LINE = { description: 'Gypsum false ceiling, 12.5 mm board', hsnSac: '6809', quantityWhole: 100, quantityMillionths: 0, unitRate: RS(850), gstRate: 1800 };
export const poLines = (): Obj[] => [{ ...LINE }];

export interface PoMade extends Obj {
  readonly id: string;
  readonly number: string;
  readonly version: number;
  readonly vendorId: string;
  readonly projectId: string | null;
}

/** A purchase order raised by procurement: `draft`, `pending` (submitted) or `approved` (by finance). */
export async function makePo(
  d: Dsec,
  options: { state?: 'draft' | 'pending' | 'approved'; vendorId?: string; projectId?: string; lines?: Obj[]; headers?: Record<string, string> } = {},
): Promise<PoMade> {
  const vendorId = options.vendorId ?? idOf(await makeVendor(d));
  const projectId = options.projectId ?? idOf(await makeProject(d));
  const created = await d.must<Obj & { id: string; version: number; number: string }>('proc', 'POST', '/api/v1/purchase-orders', { vendorId, projectId, lines: options.lines ?? poLines() }, 201, 'raise purchase order');
  let po: Obj & { id: string; version: number; number: string } = created;
  const state = options.state ?? 'draft';
  if (state !== 'draft') {
    const submitted = await d.must<Obj & { version: number }>('proc', 'POST', `/api/v1/purchase-orders/${created.id}/submit`, { expectedVersion: created.version }, [200, 201], 'submit purchase order');
    po = { ...po, ...submitted };
  }
  if (state === 'approved') {
    const approved = await d.must<Obj & { version: number }>('finance', 'POST', `/api/v1/purchase-orders/${created.id}/approve`, { expectedVersion: await orderVersion(created.id) }, [200, 201], 'approve purchase order');
    po = { ...po, ...approved };
  }
  return { ...po, id: created.id, number: created.number, vendorId, projectId } as PoMade;
}

/** The version of a purchase order, read back. */
export async function poVersion(poId: string): Promise<number> {
  return Number(await db.value('SELECT version FROM procurement.purchase_orders WHERE id = $1', [poId]));
}

/** A bill submitted by the worker vendor's own login against a fresh approved order. */
export async function makeSubmittedBill(d: Dsec, options: { amountClaimed?: string; po?: PoMade } = {}): Promise<{ id: string; poId: string; vendorId: string; billNumber: string }> {
  const po = options.po ?? (await makePo(d, { state: 'approved', vendorId: d.world.vendorId }));
  await acceptOrder(d.world.vendorLogin, po.id);
  const billNumber = d.code('BILL', 30);
  const bill = await d.must<Obj & { id: string }>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber, amountClaimed: options.amountClaimed ?? RS(100_300), narrative: 'Running bill 1' }, 201, 'vendor submits a bill');
  return { id: bill.id, poId: po.id, vendorId: po.vendorId, billNumber };
}

/** A submitted bill acknowledged by procurement. */
export async function makeAcknowledgedBill(d: Dsec, options: { taxable?: string; gst?: string; amountClaimed?: string; po?: PoMade } = {}) {
  const bill = await makeSubmittedBill(d, { ...(options.amountClaimed === undefined ? {} : { amountClaimed: options.amountClaimed }), ...(options.po === undefined ? {} : { po: options.po }) });
  await d.must('finance', 'POST', `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: options.taxable ?? RS(85_000), gstAmount: options.gst ?? RS(15_300), dueOn: isoDate(15) }, [200, 201], 'acknowledge bill');
  await pastPaymentChain(bill.id);
  return bill;
}

export async function makeContract(d: Dsec, status: 'draft' | 'active' = 'draft'): Promise<{ id: string; number: string; vendorId: string }> {
  const vendor = await makeVendor(d);
  const number = d.code('RC', 38);
  const made = await d.must<Obj & { id: string }>('proc', 'POST', '/api/v1/purchase-orders/rate-contracts', { vendorId: idOf(vendor), number, title: 'Annual rates, partitions', status }, 201, 'raise rate contract');
  return { id: made.id, number, vendorId: idOf(vendor) };
}

export async function makeStockItem(d: Dsec): Promise<Obj & { id: string; name: string }> {
  const name = d.name('Gypsum board 12.5 mm');
  const made = await d.must<Obj & { id: string }>('proc', 'POST', '/api/v1/purchase-orders/stock/items', { name, uom: 'sheet', category: 'Materials' }, 201, 'create stock item');
  return { ...made, id: made.id, name };
}

/**
 * A line of an approved order (`makePo`) that holds `whole` units at `rate` paise a unit, for a receipt to name (J-05,
 * RPT-D-17): a receipt is recorded against an order line and valued from its rate.
 */
export async function approvedLine(d: Dsec, whole: number, rate: string, vendorId?: string): Promise<string> {
  const po = await makePo(d, { state: 'approved', lines: [{ ...LINE, quantityWhole: whole, unitRate: rate }], ...(vendorId === undefined ? {} : { vendorId }) });
  return String(await db.value('SELECT id::text FROM procurement.purchase_order_lines WHERE purchase_order_id = $1 ORDER BY line_no LIMIT 1', [po.id]));
}

/** Receive stock; the route answers 204, so the movement is read back by its reference. Returns the movement id. */
export async function receiveStock(d: Dsec, itemId: string, checkedIn: boolean, warehouse = 'Central store'): Promise<string> {
  const reference = d.code('GRN', 30);
  const purchaseOrderLineId = await approvedLine(d, 40, RS(450));
  // stock lands only in a store somebody registered (CF-PO-16); registered by an earlier row is registered (409)
  await d.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: warehouse }, [201, 409], 'register the store');
  await d.must('proc', 'POST', '/api/v1/purchase-orders/stock/receipts', { stockItemId: itemId, warehouse, quantityWhole: 40, quantityMillionths: 0, reference, purchaseOrderLineId, checkedIn }, [200, 201, 204], 'receive stock');
  return String(await db.value('SELECT id::text FROM procurement.stock_movements WHERE tenant_id = $1 AND reference = $2', [d.tenant.id, reference]));
}

export async function makeLead(d: Dsec, stage = 'lead', as: Who = 'sales'): Promise<Obj & { id: string; version: number }> {
  return d.must<Obj & { id: string; version: number }>(as, 'POST', '/api/v1/projects/leads', { clientName: d.name('Anuvanshik Lifesciences'), stage, estimatedValue: RS(2_500_000), probabilityPct: 40, contactName: 'Meenakshi Pillai' }, 201, 'create lead');
}

export async function makeChangeOrder(d: Dsec, projectId: string, submitted: boolean): Promise<Obj & { id: string; version: number }> {
  const co = await d.must<Obj & { id: string; version: number }>('proc', 'POST', `/api/v1/projects/${projectId}/change-orders`, { projectId, number: d.code('CO', 30), title: 'Additional scope, partitions', costImpact: RS(120_000) }, 201, 'raise change order');
  if (!submitted) return co;
  const sent = await d.must<Obj>('proc', 'POST', `/api/v1/projects/${projectId}/change-orders/${co.id}/submit`, { expectedVersion: co.version }, [200, 201], 'submit change order');
  await pastReview(co.id);
  return { ...co, ...sent, id: co.id, version: Number(await db.value('SELECT version FROM projects.change_orders WHERE id = $1', [co.id])) };
}

export const boqLine = (n: number, description: string): Obj => ({ section: 'Ceilings', itemNo: n, description, uom: 'sqft', quantityWhole: 100, quantityMillionths: 0, rate: RS(120), costRate: RS(90) });

export async function makeBoqLine(d: Dsec, projectId: string): Promise<{ id: string; version: number; description: string }> {
  const description = d.name('False ceiling');
  await d.must('proc', 'POST', `/api/v1/projects/${projectId}/boq`, { lines: [boqLine(1, description)] }, [200, 201], 'add BOQ line');
  const row = await db.one('SELECT id::text AS id, version FROM projects.boq_items WHERE project_id = $1 AND description = $2', [projectId, description]);
  return { id: String(row['id']), version: Number(row['version']), description };
}

/** A client-portal login linked to the project (once per project). */
export async function clientLoginFor(d: Dsec, projectId: string): Promise<string> {
  await d.must('admin', 'POST', `/api/v1/settings/client-accounts/${d.world.clientLoginId}/projects`, { projectId }, [200, 201, 204], 'link the client login to the project');
  return d.world.clientLogin;
}

function syntheticPdf(title: string): Buffer {
  const text = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\n% ${title}\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

/** A file put in object storage through a presigned upload, not yet registered. */
export async function uploadObject(d: Dsec, as: Who = 'accountant', fileName = `${d.code('DOC', 30)}.pdf`): Promise<{ objectKey: string; fileName: string; url: string; fields: Record<string, string> }> {
  const bytes = syntheticPdf(fileName);
  const form = await d.must<{ objectKey: string; url: string; fields: Record<string, string> }>(as, 'POST', '/api/v1/workflow/documents/uploads', { fileName, contentType: 'application/pdf', sizeBytes: bytes.length }, [200, 201], 'start upload');
  const body = new FormData();
  for (const [k, v] of Object.entries(form.fields)) body.append(k, v);
  body.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), fileName);
  const stored = await fetch(form.url, { method: 'POST', body });
  if (!stored.ok) throw new Error(`storage refused the upload: ${String(stored.status)} ${(await stored.text()).slice(0, 200)}`);
  return { objectKey: form.objectKey, fileName, url: form.url, fields: form.fields };
}

/** A document stored and registered, by a login holding `upload_document` (the accountant's default role does). */
export async function uploadDoc(d: Dsec, entity: { entityType: string; entityId: string; projectId?: string }, as: Who = 'accountant'): Promise<Obj & { id: string; objectKey: string; fileName: string }> {
  const object = await uploadObject(d, as);
  const doc = await d.must<Obj & { id: string; objectKey: string }>(
    as,
    'POST',
    '/api/v1/workflow/documents',
    { objectKey: object.objectKey, entityType: entity.entityType, entityId: entity.entityId, fileName: object.fileName, ...(entity.projectId === undefined ? {} : { projectId: entity.projectId }) },
    [200, 201],
    'register document',
  );
  return { ...doc, fileName: object.fileName };
}

/** Pay a bill as the role that holds `approve_payment`. */
export async function payBill(d: Dsec, billId: string, paidOn: string, as: Who = 'finance', key?: string): Promise<ApiResponse<Obj>> {
  return d.call<Obj>(d.cred(as), 'POST', `/api/v1/money/bills/${billId}/pay`, { paidOn, reference: d.code('NEFT', 40) }, key === undefined ? {} : { idempotencyKey: key });
}

export const today = todayIST;
export { isoDate };

// ------------------------------------------------------------------ money builders --

/** The vendor login acts for every vendor it is linked to (CF-RG-44): link a vendor to it once. */
const linked = new Set<string>();
export async function linkVendorToLogin(d: Dsec, vendorId: string): Promise<void> {
  const key = `${d.tenant.id}:${vendorId}`;
  if (linked.has(key) || vendorId === d.world.vendorId) return;
  await d.must('admin', 'POST', `/api/v1/settings/vendor-accounts/${d.world.vendorLoginId}/vendors`, { vendorId }, [200, 201, 204], 'link the vendor to the vendor login');
  linked.add(key);
}

/** The TDS profile of a 194C vendor: the constitution decides the class (individual and HUF 1%, others 2%). */
export async function setTds194c(d: Dsec, vendorId: string, constitution: 'individual' | 'company' | 'firm'): Promise<void> {
  await d.must('accountant', 'PUT', `/api/v1/purchase-orders/vendors/${vendorId}/tds-profile`, { expectedVersion: await vendorVersion(vendorId), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution }, [200, 201], 'tds profile');
}

/** A bill for exactly `taxable` + `gst` rupees on a fresh approved order of the vendor, submitted by the vendor login and acknowledged. */
export async function ackedBillFor(d: Dsec, vendorId: string, taxable: number, gst = 0): Promise<{ id: string; poId: string }> {
  await linkVendorToLogin(d, vendorId);
  // an order worth the bill: a vendor cannot bill more than its order comes to (RPT-F-6)
  const po = await makePo(d, { state: 'approved', vendorId, lines: [{ ...LINE, quantityWhole: 1, quantityMillionths: 0, unitRate: RS(taxable + gst), gstRate: 0 }] });
  await acceptOrder(d.world.vendorLogin, po.id);
  const bill = await d.must<Obj & { id: string }>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber: d.code('BILL', 30), amountClaimed: RS(taxable + gst), narrative: 'Running bill' }, 201, 'vendor bill');
  await d.must('finance', 'POST', `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: RS(taxable), gstAmount: RS(gst), dueOn: isoDate(15) }, [200, 201], 'acknowledge');
  await pastPaymentChain(bill.id);
  return { id: bill.id, poId: po.id };
}

export interface PaymentRow {
  readonly number: string;
  readonly tds: string;
  readonly rateBp: number | null;
  readonly reason: string | null;
  readonly base: string;
  readonly net: string;
}

export async function paymentOf(billId: string): Promise<PaymentRow | null> {
  const row = await db.maybe('SELECT number, tds_amount::text AS tds, tds_rate_bp, tds_reason, tds_base::text AS base, net_paid::text AS net FROM finance.vendor_payments WHERE bill_id = $1', [billId]);
  return row === undefined ? null : { number: String(row['number']), tds: String(row['tds']), rateBp: row['tds_rate_bp'] === null ? null : Number(row['tds_rate_bp']), reason: row['tds_reason'] === null ? null : String(row['tds_reason']), base: String(row['base']), net: String(row['net']) };
}

/** `GET /export/<list>` on the web app, as one signed-in person. */
export async function exportCsv(list: string, credential: string, query = ''): Promise<{ status: number; text: string }> {
  const { COOKIE, ORIGIN } = await import('../support/env');
  const res = await fetch(`${ORIGIN.web}/export/${list}${query}`, { headers: { cookie: `${COOKIE.web}=${await sessionFor(credential)}` }, redirect: 'manual' });
  return { status: res.status, text: await res.text() };
}

/** The Indian financial year a date falls in, as the numbering prints it: `2026-27`. */
export { financialYear } from '../support/ids';
