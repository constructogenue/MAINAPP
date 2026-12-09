import { expect, type PlaywrightTestArgs, type PlaywrightTestOptions, type PlaywrightWorkerArgs, type PlaywrightWorkerOptions, type TestInfo, type TestType } from '@playwright/test';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { expectStatus, request, type Api, type ApiResponse, type Method, type RequestOptions, acceptOrder } from '../support/api';
import { db, grantsVersion, orderVersion, vendorVersion, companyVersion, taxSetupVersion } from '../support/db';
import { COOKIE, ORIGIN, RUN, sessionFor } from '../support/env';
import { test as base } from '../support/fixtures';
import { gstin, isoDate, pan, todayIST } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { expectOwnBucket } from './_helpers-b';
import { PROVISION_WAIT_MS, POOL_ROLES, inviteStaff, portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { pastPaymentChain, pastReview } from '../support/decisions';

/**
 * T-SEC (a): authorization, one row per mounted mutating route, then the
 * sensitive reads and the CSV exports.
 *
 * What is shared by every row in the files that import this:
 *
 * - `sec` — the test's context: a tenant of this worker's own (every default
 *   role, a zero-role login, and the two custom roles the plan names), the
 *   API called with the rate-limit hygiene of plan lines 52–68, and the
 *   builders that make a fresh record for each attempt.
 * - `authz()` — the engine behind the 133 route rows. Per row: the allowed
 *   role is exercised on a fresh record and must change the named table; each
 *   refused role is exercised on ANOTHER fresh record and must get 403
 *   FORBIDDEN with the table untouched. While a row's bug is open the refused
 *   role must instead get the 2xx and the table must change — `bug()`.
 *
 * Plan deviation (every row): the plan says `tenantFor`, the module's pooled
 * tenant. That tenant is shared by parts a–d, which run in parallel, and the
 * custom roles `narrow` and `doc-deleter` are created once per tenant: two
 * workers creating them would race (409 on the second role, a duplicate
 * invite). So each worker provisions one tenant for this part, once, and
 * creates both roles in it. The pool tenant is not used.
 */

export type Obj = Record<string, unknown>;
export type Who = Role | 'narrow' | 'docDeleter';

/** The compose file's local server key, read from the environment and never printed. */
const SERVER_KEY = process.env['E2E_WEB_SERVER_KEY'] ?? 'web_server_local_dev';
const OPERATOR = PLATFORM_OPERATOR.email;


// ------------------------------------------------------------------ the world --

/** Which of this worker's tenants a context speaks to. */
export type Kind = 'main' | 'settings' | 'platform' | 'audit' | 'reads';

export interface World {
  readonly tenant: Tenant;
  readonly narrow: string;
  readonly docDeleter: string;
}

const worlds = new Map<Kind, Promise<World>>();
const made = new Set<Kind>();
const workerIndex = (): string => String(process.env['TEST_WORKER_INDEX'] ?? '0');

/**
 * This worker's tenants, each made once:
 *
 * - `main`: every default role, a zero-role login, `narrow` and `doc-deleter`, the company's registration,
 *   its tax answers and the provisional statutory values (a payment needs them);
 * - `settings`: the writes to company settings that change the whole tenant (modules, numbering, tax
 *   answers, terminology), apart so that a change cannot reach the records the other rows build;
 * - `platform`: the dedicated tenant (plan: `rg-sec-platform`) that operator routes may change;
 * - `audit`: built like `main`, for the route audit (T-SEC-134), whose zero-role calls change a tenant on purpose;
 * - `reads`: built like `main`, for the read and export rows (T-SEC-136 … 185), which look at the records of `worldMoney` and
 *   `worldRecords`: one vendor (TDS 194C), one order with 10% retention, one bill paid in full and a second acknowledged and unpaid,
 *   one tax invoice, one document, and one each of lead, stock, daily report, imprest, measurement, survey, BOQ line, variation and
 *   milestone. Three rows add something of their own (148 a second vendor with a declaration, 152 a pending invite, 154 a client login
 *   and its link). None of those touches a figure the totals read: 137 (TDS challan: the one 194C payment), 140 (by-month: the one
 *   payment's net paid), 142 (receivables ageing: the one invoice) and 144 (payables ageing: the one unpaid bill) stay exact because
 *   the second vendor has no bill, payment or invoice, nothing else pays, bills or invoices in this tenant, and its one imprest is
 *   never reconciled: by-month's Paid out counts reconciled site cash too (J-14-MONEY).
 */
export function secWorld(kind: Kind = 'main'): Promise<World> {
  let existing = worlds.get(kind);
  if (existing === undefined) {
    existing = build(kind);
    worlds.set(kind, existing);
  }
  return existing;
}

/** The shared `api(...)` client with this address's headers on every call, for the support helpers that take one (`inviteStaff`). */
function apiAt(cred: string, address: string): Api {
  const headers = hygiene(address);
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

const KINDS: readonly Kind[] = ['main', 'settings', 'platform', 'audit', 'reads'];

/**
 * The address a world's set-up calls come from: `198.19.<worker mod 90>.<kind>` (below the 198.19.100-199.x range d-limits.stack.spec.ts uses), apart from the `198.18.x.y` addresses of the tests
 * (both are in the benchmarking range 198.18.0.0/15), so no set-up call spends a test's sign-in bucket.
 *
 * Set-up calls that cannot carry it: `provisionTenant`, `portalLogin` and the redemption inside `inviteStaff` (support/tenants.ts)
 * build their own client with no address and no server key, so those calls are filed under the runner's own address. They make no
 * failing call, which is what the bucket counts, but they are not under the per-test hygiene of the plan (lines 52-68).
 */
const setupAddress = (kind: Kind): string => `198.19.${String(Number(workerIndex()) % 90)}.${String(KINDS.indexOf(kind) + 1)}`;

async function build(kind: Kind): Promise<World> {
  const roles: readonly Role[] = kind === 'main' || kind === 'audit' || kind === 'reads' ? POOL_ROLES : kind === 'settings' ? ['admin', 'sales', 'zero'] : ['admin', 'director', 'zero'];
  const tenant = await provisionTenant(`sec a ${kind} w${workerIndex()}`, roles);
  const admin = tenant.users.admin;
  if (admin === undefined) throw new Error('the tenant has no admin');
  const adminApi = apiAt(admin, setupAddress(kind));
  let narrow = '';
  let docDeleter = '';
  if (kind === 'main' || kind === 'audit' || kind === 'reads') {
    // narrow: only the dashboard module and no actions (plan: Section fixtures)
    expectStatus(await adminApi.post('/api/v1/identity/roles', { key: 'narrow', label: 'Narrow' }), [200, 201], 'create role narrow');
    expectStatus(await adminApi.put('/api/v1/identity/roles/narrow/grants', { modules: ['dashboard'], actions: [], expectedGrantsVersion: await grantsVersion(tenant.id, 'narrow') }), [200, 204], 'grant narrow');
    // doc-deleter: documents + delete_document; no default role holds delete_document. A role key is
    // lowercase letters, digits and underscores, so the plan's `doc-deleter` is `doc_deleter`.
    expectStatus(await adminApi.post('/api/v1/identity/roles', { key: 'doc_deleter', label: 'Document deleter' }), [200, 201], 'create role doc_deleter');
    expectStatus(
      await adminApi.put('/api/v1/identity/roles/doc_deleter/grants', { modules: ['documents'], actions: ['delete_document', 'see_all_projects'], expectedGrantsVersion: await grantsVersion(tenant.id, 'doc_deleter') }),
      [200, 204],
      'grant doc_deleter',
    );
    narrow = await inviteStaff(adminApi, `narrow.${tenant.slug}@regress.example`, ['narrow'], 'Narrow');
    docDeleter = await inviteStaff(adminApi, `docdeleter.${tenant.slug}@regress.example`, ['doc_deleter'], 'Document deleter');
    // the registration a tax invoice and a payment read, then the answers and the provisional values
    const own = `${tenant.slug}:company`;
    expectStatus(
      await adminApi.put('/api/v1/settings/company', {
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
    expectStatus(await adminApi.put('/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(tenant.id), worksContractBundling: true, transporterPanDeclared: true, buyerTurnoverOver10Crore: false }), [200, 204], 'answer the tax set-up');
    expectStatus(await adminApi.post('/api/v1/settings/tax/statutory-values'), [200, 201, 204], 'load the provisional statutory values');
  }
  made.add(kind);
  return { tenant, narrow, docDeleter };
}

function hygiene(address: string): Record<string, string> {
  return { 'x-cog-browser-address': address, 'x-cog-server-key': SERVER_KEY };
}

let counter = 0;
let bucketChecked: Promise<void> | null = null;

// ------------------------------------------------------------------ the context --

export interface Sec {
  readonly tenant: Tenant;
  readonly testId: string;
  /** The credential of a role of this tenant. */
  cred(who: Who): string;
  /** The API, as `cred`, from this test's own address. */
  call<T = Obj>(cred: string | null, method: Method, path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>>;
  /** A setup call: must answer one of `expected`, else the test fails with the body. */
  must<T = Obj>(who: Who | string, method: Method, path: string, body: unknown, expected: number | readonly number[], what: string): Promise<T>;
  /** A name unique to this call, this test and this run. */
  name(base: string): string;
  /** A short code unique to this call, this test and this run. */
  code(prefix: string, max?: number): string;
  /** A role key (lowercase letters, digits, underscores) unique to this call. */
  roleKey(): string;
  /** The address this test's calls come from. */
  readonly address: string;
}

/** The context for one test. */
export async function makeSec(testInfo: TestInfo, testId: string, kind: Kind = 'main'): Promise<Sec> {
  // The first test of a worker to ask for a kind builds its tenant. That takes PROVISION_WAIT_MS at worst (the platform's ceiling of ten
  // provisionings a minute, waited out as `provisionTenant` does) plus the build itself: 0.8-1.7 s measured for the five kinds
  // (about fourteen invitations redeemed, two roles, the company's registration). The 30 s is slack for two workers building at once
  // on a loaded machine; it was 120 s with no measurement behind it.
  if (!made.has(kind)) testInfo.setTimeout(testInfo.timeout + PROVISION_WAIT_MS + 30_000);
  const w = await secWorld(kind);
  counter += 1;
  const address = `198.18.${String(testInfo.parallelIndex % 200)}.${String((counter % 250) + 1)}`;
  // fail fast, once a worker: a refused call from this address must be counted in ITS bucket (a wrong server key would file every
  // test of the run under the runner's one address, 50 sign-in failures in all, and 429 the rest)
  bucketChecked ??= expectOwnBucket(address);
  await bucketChecked;
  const headers = hygiene(address);
  let n = 0;
  const unique = (): string => `${testId.slice(-3)}${String((n += 1))}${RUN.slice(-6)}`;
  const sec: Sec = {
    tenant: w.tenant,
    testId,
    address,
    cred(who) {
      if (who === 'narrow') return w.narrow;
      if (who === 'docDeleter') return w.docDeleter;
      const c = w.tenant.users[who];
      if (c === undefined) throw new Error(`the tenant has no ${who} login`);
      return c;
    },
    call<T = Obj>(cred: string | null, method: Method, path: string, body?: unknown, options: RequestOptions = {}) {
      return request<T>(cred, method, path, body, { ...options, headers: { ...headers, ...options.headers } });
    },
    async must<T = Obj>(who: Who | string, method: Method, path: string, body: unknown, expected: number | readonly number[], what: string) {
      const credential = who.includes('@') ? who : sec.cred(who as Who);
      return expectStatus(await sec.call<T>(credential, method, path, body), expected, what);
    },
    name: (base) => `${base} · ${testId} · ${RUN} · ${unique()}`,
    code: (prefix, max = 24) => `${prefix}-${testId.slice(-3)}${RUN.slice(-5)}${String((n += 1))}`.toUpperCase().slice(0, max),
    roleKey: () => `r${testId.slice(-3)}${String((n += 1))}${RUN.slice(-6)}`.toLowerCase().replace(/[^a-z0-9]/g, ''),
  };
  return sec;
}

/** The suite's `test`, with `sec` (the main tenant), `secSettings` and `secPlatform`. */
export const test: TestType<PlaywrightTestArgs & PlaywrightTestOptions & { sec: Sec; secSettings: Sec; secPlatform: Sec; secAudit: Sec; secReads: Sec; testId: string }, PlaywrightWorkerArgs & PlaywrightWorkerOptions> = base.extend<{
  sec: Sec;
  secSettings: Sec;
  secPlatform: Sec;
  secAudit: Sec;
  secReads: Sec;
}>({
  sec: async ({ testId }, use, testInfo) => {
    await use(await makeSec(testInfo, testId, 'main'));
  },
  secSettings: async ({ testId }, use, testInfo) => {
    await use(await makeSec(testInfo, testId, 'settings'));
  },
  secPlatform: async ({ testId }, use, testInfo) => {
    await use(await makeSec(testInfo, testId, 'platform'));
  },
  secAudit: async ({ testId }, use, testInfo) => {
    await use(await makeSec(testInfo, testId, 'audit'));
  },
  secReads: async ({ testId }, use, testInfo) => {
    await use(await makeSec(testInfo, testId, 'reads'));
  },
});
export { expect };

// ------------------------------------------------------------------ the engine --

/**
 * What a refusal that came from the database is told (an RLS `42501` maps to FORBIDDEN with this text,
 * `packages/service-kit/src/http-errors.ts:56`). A guard in front of a route says its own words, so this one
 * is how a refusal by a guard is told from a refusal by a policy: code and status alone cannot.
 */
const RLS_MESSAGE = 'You do not have permission to do that.';

/**
 * Refusals that are 403 FORBIDDEN and are NOT the missing permission guard. A fixed route whose guard words are not yet known must
 * not be satisfied by any of these. Each is read from the code:
 * - the database policy text: packages/service-kit/src/http-errors.ts:56;
 * - an approval refused by the workflow rules (self-approval, not-entitled, ...): services/workflow/src/application/approve-in-transaction.ts:63
 *   (`approval refused: <reason>`), mapped at services/host/src/api/approvals.ts:551;
 * - the portal guards: services/host/src/api/portal.ts:148, :151, :176, :236, :323, :406;
 * - the project-team guard: services/host/src/api/team.ts:79, :111 (a guarded route's own words, never a stand-in for another route's).
 */
export const OTHER_CAUSE_REFUSALS: readonly RegExp[] = [
  /^You do not have permission to do that\.$/,
  /^approval refused:/,
  /^That principal is not here\.$/,
  /^That account is disabled\.$/,
  /^This portal is for (vendor|client) accounts\.$/,
  /^This is a portal, and that login is not a portal login\.$/,
  /^This account is not linked to a vendor\.$/,
  /^You cannot change project teams\.$/,
];

/** The words a refused caller is given: the same for every caller, or one per caller by name (`'*'` for the rest). */
export type Refusal = string | Readonly<Record<string, string>>;

/** One call to make, and how to see what it changed. */
export interface Attempt {
  readonly method: Method;
  readonly path: string;
  readonly body?: unknown;
  /** The status the allowed call answers, exactly. While the route's bug is open a refused caller gets this same one. */
  readonly status: number;
  /** What the named table holds that this call could change, as a string to compare. A route that writes nothing omits it (`pure`). */
  readonly watch?: () => Promise<string>;
  /** What the watched value must read after the allowed call (default: only that it changed). A hard delete reads `absent`. */
  readonly after?: string;
  /** The allowed caller, when it is not a role of the tenant (a portal login made for this attempt). */
  readonly as?: string;
  /** The platform answers 409 "Too many provisioning attempts" past ten a minute: wait it out (as `provisionTenant` does) rather than read it as the route's answer. */
  readonly waitOutThrottle?: boolean;
  /** What else the allowed call's answer must show; run on the answer of an open-bug refused call too (it did the same). */
  readonly check?: (res: ApiResponse<Obj>) => void;
  /**
   * Reads the row back for the fields the call sent: a hash that merely changed does not say WHAT changed. Run after
   * the allowed call, and after a refused one while the route's bug is open (it wrote the same).
   */
  readonly verify?: () => Promise<void>;
  /**
   * The guard's own words (read at the guard). Required for a route that is guarded today. For a route whose guard does not
   * exist yet (an open bug) the words are unknowable, so once fixed the refusal must at least not be the database's.
   */
  readonly refusal?: Refusal;
}

const refusalFor = (a: Attempt, caller: string): string | undefined => (a.refusal === undefined || typeof a.refusal === 'string' ? a.refusal : (a.refusal[caller] ?? a.refusal['*']));

/** A refused caller: a role, or a name and a credential (or a function making one). */
export type Refused = Who | readonly [string, string | (() => Promise<string>)];

export interface Authz {
  readonly allowed?: Who;
  /** No role may make this call (the client's signature): only the refused callers are exercised. */
  readonly nobodyAllowed?: boolean;
  readonly refused: readonly Refused[];
  /** A fresh record and the call against it; called once per actor. */
  readonly prepare: (who: 'allowed' | 'refused') => Promise<Attempt>;
  /** The logged defect(s) that make the refused roles succeed today. Empty: the route is fixed and the refusal is asserted outright. */
  readonly bugs?: readonly string[];
  /** A logged defect that makes the ALLOWED call fail today (answer 500, nothing written); once closed the allowed call must succeed. */
  readonly allowedBugs?: readonly string[];
}

interface Forbidden {
  readonly code?: string;
  readonly message?: string;
}

async function who(sec: Sec, w: Refused): Promise<{ name: string; credential: string }> {
  if (typeof w === 'string') return { name: w, credential: sec.cred(w) };
  const c = w[1];
  return { name: w[0], credential: typeof c === 'string' ? c : await c() };
}

const NOTHING = async (): Promise<string> => 'nothing watched';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One call of an attempt; a provisioning throttle is waited out when the attempt says so. */
async function send(sec: Sec, credential: string, attempt: Attempt): Promise<ApiResponse<Forbidden>> {
  for (let tries = 0; ; tries += 1) {
    const res = await sec.call<Forbidden>(credential, attempt.method, attempt.path, attempt.body);
    if (attempt.waitOutThrottle !== true || res.status !== 409 || !/too many provisioning/i.test(res.text) || tries >= 40) return res;
    await sleep(7_000);
  }
}

let capture: Array<{ attempt: Attempt; bugs: readonly string[] }> | null = null;

/** True while the route audit is only collecting calls (a row body that checks a precondition of its own tenant skips it then). */
export const capturingNow = (): boolean => capture !== null;

/**
 * Run row bodies without making their calls: each `authz()` prepares ONE fresh record and hands back the call it
 * would have made. The route audit (T-SEC-134) makes that call as the zero-role login.
 */
export async function capturing(run: () => Promise<void>): Promise<Array<{ attempt: Attempt; bugs: readonly string[] }>> {
  const taken: Array<{ attempt: Attempt; bugs: readonly string[] }> = [];
  capture = taken;
  try {
    await run();
  } finally {
    capture = null;
  }
  return taken;
}

/** What a refusal by `caller` must read, for the audit and the engine alike: the status and code, then the words. */
export function expectRefusal(res: ApiResponse<unknown>, attempt: Attempt, caller: string, label: string): void {
  const body = (res.body ?? {}) as Forbidden;
  expect(res.status, `${label}: ${res.text.slice(0, 200)}`).toBe(403);
  expect(body.code, `${label}'s refusal code`).toBe('FORBIDDEN');
  const words = refusalFor(attempt, caller);
  if (words !== undefined) expect(body.message, `${label}'s refusal is the guard's, in its words`).toBe(words);
  else {
    // the guard does not exist yet: its words are not known, but a refusal that is only the database's policy is not the fix
    expect(typeof body.message === 'string' && body.message !== '', `${label}'s refusal says why`).toBe(true);
    for (const other of OTHER_CAUSE_REFUSALS) expect(body.message, `${label} is refused for the missing permission, not for another cause`).not.toMatch(other);
  }
}


/** The row's engine: see the file comment. */
export async function authz(sec: Sec, spec: Authz): Promise<void> {
  if (capture !== null) {
    capture.push({ attempt: await spec.prepare('refused'), bugs: spec.bugs ?? [] });
    return;
  }
  if (spec.nobodyAllowed !== true) {
    // the allowed role, on a fresh record: its exact status, and exactly the named change
    const first = await spec.prepare('allowed');
    const watch1 = first.watch ?? NOTHING;
    const before = await watch1();
    const credential = first.as ?? (spec.allowed === undefined ? null : sec.cred(spec.allowed));
    if (credential === null) throw new Error('an allowed caller is needed');
    const done = await send(sec, credential, first);
    const allowedWorks = async (): Promise<void> => {
      expect(done.status, `allowed ${first.method} ${first.path}: ${done.text.slice(0, 300)}`).toBe(first.status);
      if (first.watch !== undefined) {
        const after = await watch1();
        expect(after, 'the allowed call changed the table').not.toBe(before);
        if (first.after !== undefined) expect(after, 'exactly the change the call asks for').toBe(first.after);
      }
      first.check?.(done as ApiResponse<Obj>);
      await first.verify?.();
    };
    if (spec.allowedBugs === undefined || spec.allowedBugs.length === 0) await allowedWorks();
    else {
      await bug(spec.allowedBugs, {
        symptom: async () => {
          expect(done.status, `allowed ${first.method} ${first.path} answers ${done.text.slice(0, 200)}`).toBe(500);
          expect(done.body.code).toBe('INTERNAL');
          if (first.watch !== undefined) expect(await watch1(), 'the failed call rolled back').toBe(before);
        },
        fixed: allowedWorks,
      });
    }
  }

  const guarded = spec.bugs === undefined || spec.bugs.length === 0;
  for (const w of spec.refused) {
    const actor = await who(sec, w);
    const attempt = await spec.prepare('refused');
    if (guarded && refusalFor(attempt, actor.name) === undefined) throw new Error(`${sec.testId}: ${actor.name}'s refusal needs the guard's words (Attempt.refusal)`);
    const watch = attempt.watch ?? NOTHING;
    const untouched = await watch();
    const res = await send(sec, actor.credential, attempt);
    const refusedOutright = async (): Promise<void> => {
      expectRefusal(res, attempt, actor.name, `${actor.name} ${attempt.method} ${attempt.path}`);
      expect(await watch(), `${actor.name}'s refused call left the table unchanged`).toBe(untouched);
    };
    if (guarded) {
      await refusedOutright();
    } else {
      await bug(spec.bugs ?? [], {
        symptom: async () => {
          expect(res.status, `${actor.name} ${attempt.method} ${attempt.path} gets ${String(res.status)} today: ${res.text.slice(0, 200)}`).toBe(attempt.status);
          if (attempt.watch !== undefined) {
            const now = await watch();
            expect(now, `${actor.name}'s call changed the table`).not.toBe(untouched);
            if (attempt.after !== undefined) expect(now, `${actor.name}'s call made the same change the allowed one does`).toBe(attempt.after);
          }
          attempt.check?.(res as ApiResponse<Obj>);
          await attempt.verify?.();
        },
        fixed: refusedOutright,
      });
    }
  }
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

/** Read a row back and compare the named columns, as text: the fields a call sent must be what the row now holds, not merely different. */
export async function expectRow(table: string, id: string, expected: Readonly<Record<string, string>>, what: string): Promise<void> {
  const cols = Object.keys(expected);
  const row = await db.one(`SELECT ${cols.map((c) => `t.${c}::text AS ${c}`).join(', ')} FROM ${table} t WHERE t.id = $1`, [id]);
  for (const c of cols) expect(String(row[c]), `${what}: ${c}`).toBe(expected[c]);
}

/** The same for a table with one row per tenant (no `id`). */
export async function expectTenantRow(table: string, tenantId: string, expected: Readonly<Record<string, string>>, what: string): Promise<void> {
  const cols = Object.keys(expected);
  const row = await db.one(`SELECT ${cols.map((c) => `t.${c}::text AS ${c}`).join(', ')} FROM ${table} t WHERE t.tenant_id = $1`, [tenantId]);
  for (const c of cols) expect(String(row[c]), `${what}: ${c}`).toBe(expected[c]);
}

/** How many rows of the table hold the marker anywhere in them. */
export async function markerCount(table: string, tenantId: string, marker: string): Promise<string> {
  const n = await db.value<number>(`SELECT count(*)::int FROM ${table} t WHERE t.tenant_id = $1 AND position($2 in to_jsonb(t)::text) > 0`, [tenantId, marker]);
  return String(n);
}

/** How many rows of THIS TEST'S TENANT's table have `column = value`: `db` sees every tenant, and other workers write theirs meanwhile. */
export async function countWhere(sec: Sec, table: string, column: string, value: string): Promise<string> {
  const n = await db.value<number>(`SELECT count(*)::int FROM ${table} t WHERE t.tenant_id = $1 AND t.${column}::text = $2`, [sec.tenant.id, value]);
  return String(n);
}

/** Hash of this tenant's rows with `column = value`, in a stable order (see `countWhere` for why the tenant filter). */
export async function setHash(sec: Sec, table: string, column: string, value: string): Promise<string> {
  const row = await db.one(
    `SELECT md5(coalesce(string_agg(to_jsonb(t)::text, '|' ORDER BY to_jsonb(t)::text), '')) AS h, count(*)::int AS n FROM ${table} t WHERE t.tenant_id = $1 AND t.${column}::text = $2`,
    [sec.tenant.id, value],
  );
  return `${String(row['n'])}:${String(row['h'])}`;
}

// ------------------------------------------------------------------ builders --

export const idOf = (o: Obj): string => String(o['id']);
export const versionOf = (o: Obj): number => Number(o['version']);

/** An unspecific money amount, as the wire carries paise. */
export const RS = (rupees: number): string => String(BigInt(rupees) * 100n);

export interface VendorMade extends Obj {
  readonly id: string;
}

export async function makeVendor(sec: Sec, as: Who = 'proc'): Promise<VendorMade> {
  const seed = sec.name('vendor');
  return sec.must<VendorMade>(as, 'POST', '/api/v1/purchase-orders/vendors', {
    name: seed,
    code: sec.code('VEN', 32),
    gstin: gstin(seed),
    pan: pan(seed),
  }, 201, 'create vendor');
}

export async function makeProject(sec: Sec, as: Who = 'admin', extra: Obj = {}): Promise<Obj & { id: string; code: string; name: string }> {
  const code = sec.code('PRJ', 32);
  const name = sec.name('Koramangala fit-out');
  const p = await sec.must<Obj & { id: string }>(as, 'POST', '/api/v1/projects', {
    code,
    name,
    clientName: 'Anuvanshik Lifesciences Private Limited',
    originalValue: RS(5_000_000),
    ...extra,
  }, 201, 'create project');
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { ...p, code, name };
}

export async function setProjectState(sec: Sec, projectId: string, state: string, as: Who = 'admin'): Promise<void> {
  await sec.must(as, 'POST', `/api/v1/projects/${projectId}/state`, { state }, [200, 201], `move project to ${state}`);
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
  sec: Sec,
  options: { state?: 'draft' | 'pending' | 'approved'; vendorId?: string; projectId?: string; as?: Who; lines?: Obj[] } = {},
): Promise<PoMade> {
  const vendorId = options.vendorId ?? idOf(await makeVendor(sec));
  const projectId = options.projectId ?? idOf(await makeProject(sec));
  const as = options.as ?? 'proc';
  const created = await sec.must<Obj & { id: string; version: number; number: string }>(
    as,
    'POST',
    '/api/v1/purchase-orders',
    { vendorId, projectId, lines: options.lines ?? poLines() },
    201,
    'raise purchase order',
  );
  let po: Obj & { id: string; version: number; number: string } = created;
  const state = options.state ?? 'draft';
  if (state !== 'draft') {
    const submitted = await sec.must<Obj & { version: number }>(as, 'POST', `/api/v1/purchase-orders/${created.id}/submit`, { expectedVersion: created.version }, [200, 201], 'submit purchase order');
    po = { ...po, ...submitted };
  }
  if (state === 'approved') {
    const approved = await sec.must<Obj & { version: number }>('finance', 'POST', `/api/v1/purchase-orders/${created.id}/approve`, { expectedVersion: await orderVersion(created.id) }, [200, 201], 'approve purchase order');
    po = { ...po, ...approved };
  }
  return { ...po, id: created.id, number: created.number, vendorId, projectId } as PoMade;
}

// ------------------------------------------------------------------ who decides an order (CF-RG-101) --

/** The roles the tenant's active purchase-order chain names, in stage order, as the server holds them. */
export async function poChainRoles(sec: Sec): Promise<string[]> {
  const rows = await db.many(
    `SELECT s.approver_role FROM workflow.approval_stages s
       JOIN workflow.approval_chains c ON c.tenant_id = s.tenant_id AND c.id = s.chain_id
      WHERE c.tenant_id = $1 AND c.entity_type = 'purchase_order' AND c.is_active ORDER BY s.sequence`,
    [sec.tenant.id],
  );
  return rows.map((r) => String(r['approver_role']));
}

/** A role's grants as the roles route gives them to the administrator; a retired role, or none, grants nothing. */
export async function grantsOf(sec: Sec, key: string): Promise<{ readonly modules: readonly string[]; readonly actions: readonly string[] }> {
  const roles = expectStatus(
    await sec.call<{ items: Array<{ key: string; modules: string[]; actions: string[]; retired: boolean }> }>(sec.cred('admin'), 'GET', '/api/v1/identity/roles'),
    200,
    'read the roles',
  ).items;
  const role = roles.find((r) => r.key === key && !r.retired);
  return { modules: role?.modules ?? [], actions: role?.actions ?? [] };
}

/**
 * The role that decides an order's first stage: the role the chain names. While CF-RG-101 is open that is finance;
 * once it is closed it is whichever role the chain names, so both fixes the entry allows pass (finance granted
 * `purchase_orders` and `approve_po`, or the chain naming another role).
 */
export async function poDecider(sec: Sec): Promise<Role> {
  const first = (await poChainRoles(sec))[0];
  if (isOpen('CF-RG-101')) {
    expect(first, 'the default purchase-order chain names finance while CF-RG-101 is open').toBe('finance');
    return 'finance';
  }
  const role = POOL_ROLES.find((r) => r === first);
  if (role === undefined) throw new Error(`the purchase-order chain's first stage names "${String(first)}", which has no login in this tenant`);
  return role;
}

/**
 * The decider on a default chain holds no `approve_po` and no `purchase_orders` while CF-RG-101 is open. The fix to
 * RPT-B-1 (an action checked) or N-01 (a module checked) would refuse it, so a decision row would fail for CF-RG-101's
 * reason; this names that reason instead (the CF-RG-101 entry: "The fix to RPT-B-1 or N-01 needs this one first").
 */
export function expectDeciderCanDecide(): void {
  expect(
    (isOpen('RPT-B-1') && isOpen('N-01')) || !isOpen('CF-RG-101'),
    'CF-RG-101 must be fixed before or with RPT-B-1 and N-01: the chain names finance, which holds neither approve_po nor purchase_orders',
  ).toBe(true);
}

// A tenant accepts 30 invitations an hour (invitesAcceptedPerTenant, services/host/src/rate-limit.ts:52), and
// the 14 logins of its own set-up use half of them. So the portal logins are made ONCE per worker: one vendor
// with its login, one client login that is linked to each project it is asked about.
// (kept per tenant: the route audit runs in a tenant of its own)
const vendorOnce = new Map<string, Promise<{ id: string; login: string; principalId: string }>>();
const clientOnce = new Map<string, Promise<{ email: string; principalId: string; linked: Set<string> }>>();

/** This worker's vendor and the vendor-portal login linked to it. */
export function worldVendor(sec: Sec): Promise<{ id: string; login: string; principalId: string }> {
  let made = vendorOnce.get(sec.tenant.id);
  if (made !== undefined) return made;
  made = (async () => {
    const vendor = await makeVendor(sec);
    const portal = await portalLogin(sec.tenant, 'vendor', idOf(vendor), 'Lepankar Paints vendor accounts');
    return { id: idOf(vendor), login: portal.email, principalId: portal.principalId };
  })();
  vendorOnce.set(sec.tenant.id, made);
  return made;
}

/** The principal id of this worker's client-portal login. */
export async function clientPrincipal(sec: Sec): Promise<string> {
  await clientLogin(sec, idOf(await makeProject(sec)));
  return (await (clientOnce.get(sec.tenant.id) as NonNullable<ReturnType<typeof clientOnce.get>>)).principalId;
}

/** This worker's client-portal login, linked to the project (once per project). */
export async function clientLogin(sec: Sec, projectId: string): Promise<string> {
  let pending = clientOnce.get(sec.tenant.id);
  if (pending === undefined) {
    pending = (async () => {
    const first = await makeProject(sec);
    const made = await portalLogin(sec.tenant, 'client', idOf(first), 'Anuvanshik client accounts');
    return { email: made.email, principalId: made.principalId, linked: new Set([idOf(first)]) };
    })();
    clientOnce.set(sec.tenant.id, pending);
  }
  const client = await pending;
  if (!client.linked.has(projectId)) {
    await sec.must('admin', 'POST', `/api/v1/settings/client-accounts/${client.principalId}/projects`, { projectId }, [200, 201, 204], 'link client login to project');
    client.linked.add(projectId);
  }
  return client.email;
}

export interface BillMade extends Obj {
  readonly id: string;
  readonly poId: string;
  readonly vendorId: string;
}

/** A bill submitted by the vendor's own login against a fresh approved order. */
export async function makeSubmittedBill(sec: Sec): Promise<BillMade> {
  const vendor = await worldVendor(sec);
  const po = await makePo(sec, { state: 'approved', vendorId: vendor.id });
  const login = vendor.login;
  await acceptOrder(login, po.id);
  const bill = await sec.must<Obj & { id: string }>(
    login,
    'POST',
    '/api/v1/portal/vendor/bills',
    { purchaseOrderId: po.id, billNumber: sec.code('BILL', 30), amountClaimed: RS(100_300), narrative: 'Running bill 1' },
    201,
    'vendor submits a bill',
  );
  return { ...bill, poId: po.id, vendorId: po.vendorId };
}

/** A submitted bill acknowledged by finance (`approve_payment`, accounts payable; proc is the role refused there, T-SEC-023). */
export async function makeAcknowledgedBill(sec: Sec): Promise<BillMade> {
  const bill = await makeSubmittedBill(sec);
  await sec.must('finance', 'POST', `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: RS(85_000), gstAmount: RS(15_300), dueOn: isoDate(15) }, [200, 201], 'acknowledge bill');
  await pastPaymentChain(bill.id);
  return bill;
}

// ------------------------------------------------------------------ the CSV export --

/** `GET /export/<list>` on the web app, as one signed-in person (the app reads the credential from its cookie). */
export async function exportCsv(list: string, credential: string, query = ''): Promise<{ status: number; type: string; disposition: string; text: string }> {
  const res = await fetch(`${ORIGIN.web}/export/${list}${query}`, { headers: { cookie: `${COOKIE.web}=${await sessionFor(credential)}` }, redirect: 'manual' });
  return { status: res.status, type: res.headers.get('content-type') ?? '', disposition: res.headers.get('content-disposition') ?? '', text: await res.text() };
}

export { todayIST, isoDate, OPERATOR };

// ------------------------------------------------------------------ documents --

function syntheticPdf(title: string): Buffer {
  const text = `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\n% ${title}\ntrailer << /Root 1 0 R >>\n%%EOF\n`;
  return Buffer.from(text, 'latin1');
}

/** A file put in object storage through a presigned upload, not yet registered. */
export async function uploadObject(sec: Sec, as: Who = 'accountant'): Promise<{ objectKey: string; fileName: string }> {
  const fileName = `${sec.code('DOC', 30)}.pdf`;
  const bytes = syntheticPdf(fileName);
  const form = await sec.must<{ objectKey: string; url: string; fields: Record<string, string> }>(
    as,
    'POST',
    '/api/v1/workflow/documents/uploads',
    { fileName, contentType: 'application/pdf', sizeBytes: bytes.length },
    [200, 201],
    'start upload',
  );
  const body = new FormData();
  for (const [k, v] of Object.entries(form.fields)) body.append(k, v);
  body.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), fileName);
  const stored = await fetch(form.url, { method: 'POST', body });
  if (!stored.ok) throw new Error(`storage refused the upload: ${String(stored.status)} ${(await stored.text()).slice(0, 200)}`);
  return { objectKey: form.objectKey, fileName };
}

/** A document stored and registered, by a login holding `upload_document` (the accountant's default role does). */
export async function uploadDoc(sec: Sec, entity: { entityType: string; entityId: string; projectId?: string }, as: Who = 'accountant'): Promise<Obj & { id: string; objectKey: string; fileName: string }> {
  const object = await uploadObject(sec, as);
  const doc = await sec.must<Obj & { id: string; objectKey: string }>(
    as,
    'POST',
    '/api/v1/workflow/documents',
    { objectKey: object.objectKey, entityType: entity.entityType, entityId: entity.entityId, fileName: object.fileName, ...(entity.projectId === undefined ? {} : { projectId: entity.projectId }) },
    [200, 201],
    'register document',
  );
  return { ...doc, fileName: object.fileName, objectKey: object.objectKey };
}

export async function makeStockItem(sec: Sec): Promise<Obj & { id: string }> {
  return sec.must<Obj & { id: string }>('proc', 'POST', '/api/v1/purchase-orders/stock/items', { name: sec.name('Gypsum board 12.5 mm'), uom: 'sheet', category: 'Materials' }, 201, 'create stock item');
}

/**
 * A line of an approved order (`makePo`) that holds `whole` units at `rate` paise a unit, for a receipt to name (J-05,
 * RPT-D-17): a receipt is recorded against an order line and valued from its rate.
 */
export async function approvedLine(sec: Sec, whole: number, rate: string): Promise<string> {
  const po = await makePo(sec, { state: 'approved', lines: [{ ...LINE, quantityWhole: whole, unitRate: rate }] });
  return String(await db.value('SELECT id::text FROM procurement.purchase_order_lines WHERE purchase_order_id = $1 ORDER BY line_no LIMIT 1', [po.id]));
}

/** Receive stock; the route answers 204, so the movement is read back by its reference. Returns the movement id. */
export async function receiveStock(sec: Sec, itemId: string, checkedIn: boolean): Promise<string> {
  const reference = sec.code('GRN', 30);
  const purchaseOrderLineId = await approvedLine(sec, 40, RS(450));
  // stock lands only in a store somebody registered (CF-PO-16); registered by an earlier row is registered (409)
  await sec.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: 'Central store' }, [201, 409], 'register the store');
  await sec.must('proc', 'POST', '/api/v1/purchase-orders/stock/receipts', { stockItemId: itemId, warehouse: 'Central store', quantityWhole: 40, quantityMillionths: 0, reference, purchaseOrderLineId, checkedIn }, [200, 201, 204], 'receive stock');
  return String(await db.value('SELECT id FROM procurement.stock_movements WHERE tenant_id = $1 AND reference = $2', [sec.tenant.id, reference]));
}

export async function makeContract(sec: Sec): Promise<{ id: string; number: string }> {
  const vendor = await makeVendor(sec);
  const number = sec.code('RC', 38);
  const made = await sec.must<Obj & { id: string }>('proc', 'POST', '/api/v1/purchase-orders/rate-contracts', { vendorId: idOf(vendor), number, title: 'Annual rates, partitions', status: 'draft' }, 201, 'raise rate contract');
  return { id: made.id, number };
}

/** The principal id of one login of the tenant (read back: the invite flow returns none). */
export async function principalIdOf(sec: Sec, who: Who | string): Promise<string> {
  const email = who.includes('@') ? who : sec.cred(who as Who);
  return String(await db.value('SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2', [sec.tenant.id, email]));
}

/** The tenant-keyed row (a table with one row per tenant), hashed. */
export async function tenantRowHash(table: string, tenantId: string): Promise<string> {
  const row = await db.maybe(`SELECT md5(to_jsonb(t)::text) AS h FROM ${table} t WHERE t.tenant_id = $1`, [tenantId]);
  return row === undefined ? 'absent' : String(row['h']);
}

// ------------------------------------------------------------------ what the read rows look at --

export interface MoneyWorld {
  readonly vendorId: string;
  readonly vendorName: string;
  readonly vendorPan: string;
  readonly vendorLogin: string;
  readonly projectId: string;
  readonly projectCode: string;
  readonly poId: string;
  readonly poNumber: string;
  readonly billId: string;
  readonly billNumber: string;
  /** A second bill on the order, acknowledged and not paid: the payables lists show only what is still owed. */
  readonly openBillNumber: string;
  readonly openBillId: string;
  /** The paid bill's payment voucher and the order's retention holding, for the by-id reads (CF-MNY-08). */
  readonly paymentId: string;
  readonly holdingId: string;
  readonly invoiceId: string;
  readonly invoiceNumber: string;
  readonly invoiceDescription: string;
  readonly documentId: string;
  readonly documentFileName: string;
  readonly documentObjectKey: string;
  /** The paid bill's payment: what was paid out (net of tax deducted and retention withheld) and the tax deducted, in paise. */
  readonly netPaid: string;
  readonly tdsAmount: string;
}

const moneyOnce = new Map<string, Promise<MoneyWorld>>();

/**
 * One vendor with a TDS profile, an approved order with retention, a bill paid in full and a tax invoice to a
 * client, plus a stored document — made once per worker. The read rows (T-SEC-136 … 158) only look at it, so
 * sharing it between them changes nothing for the others.
 */
export function worldMoney(sec: Sec): Promise<MoneyWorld> {
  const existing = moneyOnce.get(sec.tenant.id);
  if (existing !== undefined) return existing;
  const built = (async () => {
    const vendor = await worldVendor(sec);
    const row = await db.one('SELECT name, pan FROM procurement.vendors WHERE id = $1', [vendor.id]);
    await sec.must('accountant', 'PUT', `/api/v1/purchase-orders/vendors/${vendor.id}/tds-profile`, { expectedVersion: await vendorVersion(vendor.id), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'company' }, [200, 201], 'tds profile');
    const project = await makeProject(sec);
    // worth the two bills below: a vendor cannot bill more than its order comes to (RPT-F-6)
    const po = await makePo(sec, { state: 'approved', vendorId: vendor.id, projectId: project.id, lines: [{ ...poLines()[0], quantityWhole: 1, quantityMillionths: 0, unitRate: RS(1_180_000), gstRate: 0 }] });
    await sec.must('finance', 'POST', '/api/v1/purchase-orders/retention', { purchaseOrderId: po.id, retentionRateBp: 1000 }, [200, 201], 'record retention');
    await acceptOrder(vendor.login, po.id);
    const billNumber = sec.code('RB', 30);
    const bill = await sec.must<Obj & { id: string }>(vendor.login, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber, amountClaimed: RS(590_000), narrative: 'Running bill 1' }, 201, 'vendor bill');
    await sec.must('finance', 'POST', `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: RS(500_000), gstAmount: RS(90_000), dueOn: isoDate(15) }, [200, 201], 'acknowledge');
    await pastPaymentChain(bill.id);
  await pastPaymentChain(bill.id);
    await sec.must('accountant', 'POST', `/api/v1/money/bills/${bill.id}/pay`, { paidOn: todayIST(), reference: sec.code('NEFT', 40) }, [200, 201], 'pay');
    const openBillNumber = sec.code('OB', 30);
    const open = await sec.must<Obj & { id: string }>(vendor.login, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber: openBillNumber, amountClaimed: RS(590_000), narrative: 'Running bill 2' }, 201, 'second vendor bill');
    await sec.must('finance', 'POST', `/api/v1/purchase-orders/bills/${open.id}/acknowledge`, { taxableAmount: RS(500_000), gstAmount: RS(90_000), dueOn: isoDate(15) }, [200, 201], 'acknowledge the second bill');
    await pastPaymentChain(open.id);
    const invoiceDescription = sec.name('Running account bill 1');
    await sec.must('accountant', 'POST', '/api/v1/money/client-invoices', {
      projectId: project.id,
      invoiceDate: todayIST(),
      expectedOn: isoDate(30),
      certifiedOn: todayIST(),
      description: invoiceDescription,
      taxableAmount: RS(100_000),
      placeOfSupply: '29',
      clientGstin: gstin(`${sec.tenant.slug}:client`, '29'),
    }, [200, 201], 'tax invoice');
    const invoice = await db.one('SELECT id::text AS id, number FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2', [sec.tenant.id, invoiceDescription]);
    const invoiceId = String(invoice['id']);
    const payment = await db.one('SELECT id::text AS id, net_paid::text AS net_paid, tds_amount::text AS tds_amount FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2', [sec.tenant.id, bill.id]);
    const holdingId = String(await db.value('SELECT id::text FROM procurement.retention_holdings WHERE tenant_id = $1 AND purchase_order_id = $2', [sec.tenant.id, po.id]));
    const doc = await uploadDoc(sec, { entityType: 'project', entityId: project.id, projectId: project.id });
    return {
      vendorId: vendor.id,
      vendorName: String(row['name']),
      vendorPan: String(row['pan']),
      vendorLogin: vendor.login,
      projectId: project.id,
      projectCode: project.code,
      poId: po.id,
      poNumber: po.number,
      billId: bill.id,
      billNumber,
      openBillNumber,
      openBillId: open.id,
      paymentId: String(payment['id']),
      holdingId,
      invoiceId,
      invoiceNumber: String(invoice['number']),
      invoiceDescription,
      documentId: doc.id,
      documentFileName: doc.fileName,
      // the download's URL names the key the document is filed under (`documents/<uuid>`), not the upload's staged one (RPT-C-31)
      documentObjectKey: String(await db.value('SELECT object_key FROM workflow.documents WHERE id = $1', [doc.id])),
      netPaid: String(payment['net_paid']),
      tdsAmount: String(payment['tds_amount']),
    };
  })();
  moneyOnce.set(sec.tenant.id, built);
  return built;
}

/** Paise as the exports print them: rupees in Indian grouping (lakhs and crores), two decimals, no symbol. */
export function inr(paise: bigint | string): string {
  const value = BigInt(paise);
  const whole = (value / 100n).toString();
  const grouped = whole.length <= 3 ? whole : `${whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${whole.slice(-3)}`;
  return `${grouped}.${(value % 100n).toString().padStart(2, '0')}`;
}

export interface RecordsWorld {
  readonly leadName: string;
  readonly stockItemName: string;
  readonly reportNotes: string;
  readonly imprestPurpose: string;
  readonly measurementDescription: string;
  readonly recceFloor: string;
  readonly boqDescription: string;
  readonly coNumber: string;
  readonly milestoneName: string;
  /** The number of the order priced above its rate contract. */
  readonly rateOrderNumber: string;
}

const recordsOnce = new Map<string, Promise<RecordsWorld>>();

/**
 * One record of each kind the CSV exports list that `worldMoney` does not hold, on the world's project: a lead, a stocked item, a
 * daily report, an imprest request, a measurement, a site survey, a BOQ line, a variation sent to the client and not signed, a
 * milestone due this week, and an order priced above its rate contract. Each carries a name of its own, so an export that holds
 * it holds THIS tenant's record and not merely a header row.
 */
export function worldRecords(sec: Sec): Promise<RecordsWorld> {
  const existing = recordsOnce.get(sec.tenant.id);
  if (existing !== undefined) return existing;
  const built = (async () => {
    const m = await worldMoney(sec);
    // a project is a site (on the Site today report) only while it is in progress
    await setProjectState(sec, m.projectId, 'won');
    await setProjectState(sec, m.projectId, 'in_progress');
    const leadName = sec.name('Anuvanshik Lifesciences');
    await sec.must('proc', 'POST', '/api/v1/projects/leads', { clientName: leadName, stage: 'lead', estimatedValue: RS(2_500_000), probabilityPct: 40 }, 201, 'create lead');

    const item = await makeStockItem(sec);
    await receiveStock(sec, item.id, true);
    const stockItemName = String(await db.value('SELECT name FROM procurement.stock_items WHERE id = $1', [item.id]));

    const reportNotes = sec.name('Ceiling grid complete on level 3');
    await sec.must('manager', 'POST', '/api/v1/siteops/daily-reports', { projectId: m.projectId, reportDate: todayIST(), notes: reportNotes, manpower: [{ floor: 'Level 3', trade: 'Carpentry', headCount: 12 }] }, [200, 201], 'file a daily report');

    const imprestPurpose = sec.name('Cash for sundry site expenses');
    await sec.must('site', 'POST', '/api/v1/siteops/imprest', { projectId: m.projectId, purpose: imprestPurpose, amountRequested: RS(10_000) }, [200, 201], 'request imprest');

    const measurementDescription = sec.name('Partition wall, level 3');
    await sec.must('proc', 'POST', '/api/v1/siteops/measurements', { projectId: m.projectId, description: measurementDescription, uom: 'sqft', quantityWhole: 480, quantityMillionths: 0, signedByClient: 'Client site representative', measuredOn: todayIST() }, [200, 201], 'record a measurement');

    const recceFloor = sec.name('Level 3');
    await sec.must('proc', 'POST', '/api/v1/siteops/recces', { projectId: m.projectId, recceOn: todayIST(), clientPresent: true, siteCondition: 'bare_shell', floorNumber: recceFloor.slice(0, 60), observations: 'Slab to slab height 3.2 m' }, [200, 201], 'record a site survey');

    const boqDescription = sec.name('False ceiling');
    await sec.must('proc', 'POST', `/api/v1/projects/${m.projectId}/boq`, { lines: [{ section: 'Ceilings', itemNo: 1, description: boqDescription, uom: 'sqft', quantityWhole: 100, quantityMillionths: 0, rate: RS(120), costRate: RS(90) }] }, [200, 201], 'add a BOQ line');

    const coNumber = sec.code('CO', 30);
    const co = await sec.must<Obj & { id: string; version: number }>('admin', 'POST', `/api/v1/projects/${m.projectId}/change-orders`, { projectId: m.projectId, number: coNumber, title: 'Additional scope, partitions', costImpact: RS(120_000) }, 201, 'raise a change order');
    await sec.must('admin', 'POST', `/api/v1/projects/${m.projectId}/change-orders/${co.id}/submit`, { expectedVersion: co.version }, [200, 201], 'send the change order to the client');
    await pastReview(co.id);

    const milestoneName = sec.name('False ceiling, level 3');
    await sec.must('manager', 'POST', `/api/v1/design-build/milestones/projects/${m.projectId}`, { name: milestoneName, trade: 'Ceilings', plannedStart: todayIST(), plannedFinish: todayIST() }, [200, 201], 'plan a milestone');

    // an order priced above what its vendor agreed: a rate contract in force today, then a line for the same trade at a higher rate
    const trade = sec.code('TRD', 16);
    await sec.must('admin', 'POST', '/api/v1/settings/trade-packages', { code: trade, name: sec.name('Ceilings').slice(0, 80), sortOrder: 40 }, [200, 201], 'add the trade package the contract names');
    const vendor = await makeVendor(sec);
    await sec.must('proc', 'POST', '/api/v1/purchase-orders/rate-contracts', {
      vendorId: idOf(vendor),
      number: sec.code('RC', 38),
      title: 'Annual rates, ceilings',
      status: 'active',
      items: [{ tradeCode: trade, description: 'Gypsum false ceiling', uom: 'sqft', contractRate: RS(700), validFrom: isoDate(-30), validTo: isoDate(300) }],
    }, 201, 'raise a rate contract');
    const rateProject = await makeProject(sec);
    const dear = await sec.must<Obj & { id: string; number: string }>('proc', 'POST', '/api/v1/purchase-orders', { vendorId: idOf(vendor), projectId: rateProject.id, lines: [{ ...poLines()[0], tradeCode: trade }] }, 201, 'raise an order above the agreed rate');
    return {
      leadName,
      stockItemName,
      reportNotes,
      imprestPurpose,
      measurementDescription,
      recceFloor: recceFloor.slice(0, 60),
      boqDescription,
      coNumber,
      milestoneName,
      rateOrderNumber: dear.number,
    };
  })();
  recordsOnce.set(sec.tenant.id, built);
  return built;
}

// ------------------------------------------------------------------ the rows, shared with the route audit --

export interface RowOptions {
  /** Which tenant the row's test runs in. */
  readonly fixture: 'sec' | 'secSettings';
  /** Part of the route audit (a staff route that is not per-principal). */
  readonly audited: boolean;
  /** Runs last in the audit: it changes the whole tenant. */
  readonly late: boolean;
}

export interface Row extends RowOptions {
  readonly id: string;
  /** `METHOD /path` as the plan's title gives it (without the /api/v1 prefix). */
  readonly route: string;
  readonly run: (sec: Sec) => Promise<void>;
}

/** Every row registered by a `_rows-*.ts` module, in this worker. */
export const ROWS = new Map<string, Row>();

/** Register a row's body: its test runs it, and so does the route audit. */
export function row(id: string, route: string, options: RowOptions, run: (sec: Sec) => Promise<void>): void {
  if (ROWS.has(id)) throw new Error(`row ${id} is registered twice`);
  ROWS.set(id, { id, route, ...options, run });
}

export async function runRow(id: string, sec: Sec): Promise<void> {
  const found = ROWS.get(id);
  if (found === undefined) throw new Error(`no row ${id}`);
  await found.run(sec);
}

const linkTargets = new Map<string, Promise<string>>();

/**
 * A vendor-portal login that exists only to be linked to and unlinked from vendors (T-SEC-095, 096). It is
 * not `worldVendor`'s: the vendor portal acts for the FIRST vendor a login is linked to
 * (`services/host/src/api/portal.ts:322`, `:402`), so a second link on the login the other rows bill with
 * would take their bills away from it.
 */
export function vendorLinkTarget(sec: Sec): Promise<string> {
  let made = linkTargets.get(sec.tenant.id);
  if (made === undefined) {
    made = (async () => {
      const first = await makeVendor(sec);
      return (await portalLogin(sec.tenant, 'vendor', idOf(first), 'Link target vendor accounts')).principalId;
    })();
    linkTargets.set(sec.tenant.id, made);
  }
  return made;
}
