import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { expect } from '@playwright/test';
import { api, expectStatus, request, type Api, type ApiResponse, type Method, type RequestOptions, acceptOrder } from '../support/api';
import { bug, isOpen } from '../support/known-bugs';
import { briefRead, db, grantsVersion, orderVersion, stagesVersion, vendorVersion, companyVersion, taxSetupVersion, terminologyRead, operationalVersion } from '../support/db';
import { DB_NAME, RUN } from '../support/env';
import { gstin, idemKey, isoDate, pan, todayIST } from '../support/ids';
import { teamUp } from '../support/team';
import {
  PROVISION_WAIT_MS,
  inviteStaff,
  portalLogin,
  provisionTenant,
  STAFF_ROLES,
  type Tenant,
} from '../support/tenants';
import { pastBoqApproval, pastPaymentChain, pastReview } from '../support/decisions';

/**
 * Helpers for T-SEC part b (186-252): tenant and portal isolation.
 *
 * The world: two tenants of our own (never the seeded demo tenants). A is the
 * victim and holds one record of every kind a route addresses by id, each named
 * with a marker; B is the attacker's, with just enough records of its own to
 * put B's ids beside A's in a path. Both are built once, through the API, and
 * kept in a file so a worker restart (after any failure) and the other workers
 * reuse them rather than spend the provisioning ceiling again.
 *
 * What makes a 404 here mean "isolation" and not "typo": every call is made
 * twice, once with A's real ids and once with the same ids swapped for fresh
 * random ones. The two answers must be the same 404 with the same message once
 * ids are blanked, so a foreign id is indistinguishable from none, and the
 * rows A holds are hashed before and after, so "404" cannot hide a write.
 */

/** The web app's server credential: the compose file's local literal. */
export const SERVER_KEY = process.env['E2E_WEB_SERVER_KEY'] ?? 'web_server_local_dev';

/** Provisioning two tenants and building their records, on top of a test's own time. */
export const WORLD_MS = 2 * PROVISION_WAIT_MS + 420_000;

// ---------------------------------------------------------------- calls --

let seq = 0;

function addressHeaders(address: string): Record<string, string> {
  return { 'x-cog-browser-address': address, 'x-cog-server-key': SERVER_KEY };
}

/** The shared `api(...)` client with this address's headers on every call, for support helpers that take one (`inviteStaff`). */
function apiAt(cred: string, address: string): Api {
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
 * Fail fast when the server key is not the API's: the API believes `x-cog-browser-address` only with the right key, and
 * otherwise files the call under the runner's own socket address, where every test of the run would share one bucket
 * of 50 sign-in failures. So: one call with an unknown bearer and this address must add exactly one hit to the
 * sign-in bucket of that address (`sign-in:address:<sha256(address)[:32]>`, services/host/src/rate-limit.ts `hashed`).
 */
export async function expectOwnBucket(address: string): Promise<void> {
  const bucket = `sign-in:address:${createHash('sha256').update(address, 'utf8').digest('hex').slice(0, 32)}`;
  const hits = async (): Promise<number> => Number(await db.value(`SELECT coalesce(sum(hits), 0)::int FROM identity.rate_windows WHERE bucket = $1`, [bucket]));
  const before = await hits();
  // a ghost of its own per call: the identifier bucket allows 10 failures per 15 minutes (rate-limit.ts), and every
  // module calls this probe, so one ghost per run was answered 429 from the eleventh probe on (as `_helpers-d.ts` does)
  const res = await request(`ghost-${RUN}-${randomUUID().slice(0, 8)}@x.example`, 'GET', '/api/v1/projects', undefined, { headers: addressHeaders(address) });
  // CF-RG-47: the contract answers a credential that identifies nobody 401 AUTH_INVALID (errors.ts); the API answers 403
  // TENANT_NOT_RESOLVED. Every module calls this probe, so the symptom stays behind bug(), as in _helpers-d.ts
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
  expect(
    (await hits()) - before,
    `the refused call is counted against ${address}'s own sign-in bucket (a wrong E2E_WEB_SERVER_KEY would file it under the runner's address)`,
  ).toBe(1);
}

/** A browser address of this test's own (plan lines 52-68): `198.18.<lane>.<n>`. */
function nextAddress(): string {
  seq += 1;
  const lane = 120 + Number(process.env['TEST_PARALLEL_INDEX'] ?? process.env['TEST_WORKER_INDEX'] ?? '0');
  return `198.18.${String(lane % 256)}.${String((seq % 250) + 1)}`;
}

export interface Actor {
  readonly cred: string;
  call: <T = unknown>(method: Method, path: string, body?: unknown, key?: string) => Promise<ApiResponse<T>>;
  get: <T = unknown>(path: string) => Promise<ApiResponse<T>>;
  post: <T = unknown>(path: string, body?: unknown, key?: string) => Promise<ApiResponse<T>>;
  put: <T = unknown>(path: string, body?: unknown) => Promise<ApiResponse<T>>;
  patch: <T = unknown>(path: string, body?: unknown) => Promise<ApiResponse<T>>;
  del: <T = unknown>(path: string) => Promise<ApiResponse<T>>;
}

export interface Ctx {
  readonly address: string;
  as: (cred: string) => Actor;
}

/** One per test: every call it makes carries the same address and the server key, so it has a rate-limit bucket of its own. */
export function testCtx(address = nextAddress()): Ctx {
  const headers = addressHeaders(address);
  return {
    address,
    as: (cred) => {
      const call = <T>(method: Method, path: string, body?: unknown, key?: string) =>
        request<T>(cred, method, path, body, { headers, ...(key === undefined ? {} : { idempotencyKey: key }) });
      return {
        cred,
        call,
        get: (p) => call('GET', p),
        post: (p, b, k) => call('POST', p, b, k),
        put: (p, b) => call('PUT', p, b),
        patch: (p, b) => call('PATCH', p, b),
        del: (p) => call('DELETE', p),
      };
    },
  };
}

// ---------------------------------------------------------------- world --

export interface Side {
  readonly tenant: Tenant;
  /** Holds the `admin` role. */
  readonly admin: string;
  /** Holds every default role: the strongest login a tenant can have. */
  readonly strong: string;
  readonly proc: string;
  readonly finance: string;
  readonly ids: Readonly<Record<string, string>>;
  /** Extra values a row needs (names, object keys). */
  readonly vals: Readonly<Record<string, string>>;
}

export interface World {
  readonly version: string;
  readonly tag: string;
  /** In every name A holds. */
  readonly markerA: string;
  readonly markerB: string;
  readonly a: Side;
  readonly b: Side;
}

const WORLD_VERSION = 'b8';

export function idOf(side: Side, key: string): string {
  const v = side.ids[key];
  if (v === undefined) throw new Error(`the world has no "${key}" on ${side.tenant.slug}`);
  return v;
}

export function valOf(side: Side, key: string): string {
  const v = side.vals[key];
  if (v === undefined) throw new Error(`the world has no value "${key}" on ${side.tenant.slug}`);
  return v;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Build `name` once for every worker and every run that finds it still valid.
 * One builder at a time (an atomic mkdir is the lock); the rest wait for the
 * file. `valid` says whether a cached build is still usable on this database.
 */
export async function shared<T>(name: string, build: () => Promise<T>, valid: (value: T) => Promise<boolean>): Promise<T> {
  const file = join(tmpdir(), `cog-sec-b-${name}.json`);
  const lock = `${file}.lock`;
  const deadline = Date.now() + WORLD_MS;
  for (;;) {
    if (existsSync(file)) {
      try {
        const cached = JSON.parse(readFileSync(file, 'utf8')) as T;
        if (await valid(cached)) return cached;
      } catch {
        // unreadable or stale: build it again
      }
    }
    try {
      mkdirSync(lock);
    } catch {
      // someone else is building; a lock older than the build can take is abandoned
      try {
        if (Date.now() - statSync(lock).mtimeMs > WORLD_MS) rmSync(lock, { recursive: true, force: true });
      } catch {
        // gone already
      }
      if (Date.now() > deadline) throw new Error(`waited ${String(WORLD_MS)} ms for another worker to build ${name}`);
      await sleep(2_000);
      continue;
    }
    try {
      if (existsSync(file)) {
        // built while we were taking the lock
        try {
          const cached = JSON.parse(readFileSync(file, 'utf8')) as T;
          if (await valid(cached)) return cached;
        } catch {
          // stale
        }
      }
      const built = await build();
      const tmp = `${file}.${String(process.pid)}`;
      writeFileSync(tmp, JSON.stringify(built));
      renameSync(tmp, file);
      return built;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}

/**
 * Hold the world for one test, across every worker: the victim (A) and the attacker (B) are shared by all the
 * `b-*.api.spec.ts` files, and the run is `fullyParallel`. `probe` counts B's rows before and after an attack and
 * hashes A's, so a write another test makes to either tenant in that window reads as the attack's effect: T-SEC-223's
 * control created an order in B while T-SEC-224 was counting B's orders (full run of 2026-11-04).
 *
 * One holder at a time, by an atomic mkdir like `shared`. The lock records the run and the holder's pid: a lock left
 * by another run, or by a worker that has died, is moved aside atomically (renamed to a name only this waiter knows,
 * then removed), so two waiters cannot both take it over; a release removes the lock only while it is still this
 * worker's. A holder can legitimately run for minutes (the sweeps, and b-db building the world inside its test), so
 * the test's timeout is raised by the longest a hold may last BEFORE waiting, and set to its base plus the time
 * actually waited once the lock is held: queueing behind another worker's test is not reported as this test being
 * slow. `releaseWorld` (an `afterEach`) releases the hold, or cancels a wait still in progress. Every test in the eight
 * files is held, catalogue checks included: one that touches neither tenant waits seconds at most, which is cheaper
 * than a hold a later test forgets to take.
 */
const WORLD_HOLD = join(tmpdir(), `cog-sec-b-world-${DB_NAME}.hold`);
const HOLD_MAX_MS = WORLD_MS + 600_000;
const HOLD_OWNER = `${RUN}:${String(process.pid)}`;
let holding = false;
let waiting: { cancelled: boolean } | null = null;

export async function holdWorld(t: { setTimeout(ms: number): void; info(): { timeout: number } }): Promise<void> {
  const base = t.info().timeout;
  t.setTimeout(base + HOLD_MAX_MS);
  const started = Date.now();
  const me = { cancelled: false };
  waiting = me;
  for (;;) {
    if (me.cancelled) return;
    try {
      mkdirSync(WORLD_HOLD);
      writeFileSync(join(WORLD_HOLD, 'owner'), HOLD_OWNER);
      if (me.cancelled) {
        dropOwnHold();
        return;
      }
      holding = true;
      waiting = null;
      t.setTimeout(base + (Date.now() - started));
      return;
    } catch {
      takeOverIfAbandoned();
      await sleep(200);
    }
  }
}

/** `afterEach`: release the hold, or stop a wait that the test's timeout cut short. */
export function releaseWorld(): void {
  if (waiting !== null) waiting.cancelled = true;
  waiting = null;
  if (holding) dropOwnHold();
  holding = false;
}

function dropOwnHold(): void {
  try {
    if (readFileSync(join(WORLD_HOLD, 'owner'), 'utf8') === HOLD_OWNER) rmSync(WORLD_HOLD, { recursive: true, force: true });
  } catch {
    // not there, or not ours
  }
}

/** A lock from another run, a dead worker or older than any hold can last is moved aside and removed. */
function takeOverIfAbandoned(): void {
  let owner: string;
  let age: number;
  try {
    owner = readFileSync(join(WORLD_HOLD, 'owner'), 'utf8');
    age = Date.now() - statSync(WORLD_HOLD).mtimeMs;
  } catch {
    return; // released, or taken a moment ago and its owner not written yet
  }
  const [run, pid] = owner.split(':');
  if (run === RUN && age <= HOLD_MAX_MS && pidAlive(Number(pid))) return;
  const aside = `${WORLD_HOLD}.abandoned.${String(process.pid)}.${randomUUID()}`;
  try {
    renameSync(WORLD_HOLD, aside);
  } catch {
    return; // another waiter moved it first, or it was released
  }
  // the rename and the read are not one step: put back a lock that turned out to be live
  try {
    const moved = readFileSync(join(aside, 'owner'), 'utf8');
    if (moved !== owner) {
      try {
        renameSync(aside, WORLD_HOLD);
        return;
      } catch {
        // a new holder has it already; the moved one is stale by now
      }
    }
  } catch {
    // unreadable: abandoned
  }
  rmSync(aside, { recursive: true, force: true });
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let worldOnce: Promise<World> | null = null;

/** The victim and the attacker, built once per worker (and once per database). */
export function getWorld(): Promise<World> {
  worldOnce ??= (async () => {
    await expectOwnBucket(nextAddress());
    return shared<World>('world', buildWorld, async (w) => {
      if (w.version !== WORLD_VERSION) return false;
      const found = await db.many(`SELECT id::text AS id FROM tenancy.tenants WHERE id = ANY($1::uuid[])`, [[w.a.tenant.id, w.b.tenant.id]]);
      return found.length === 2;
    });
  })();
  return worldOnce;
}

async function principalId(tenantId: string, email: string): Promise<string> {
  return String(await db.value(`SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenantId, email]));
}

async function firstId(table: string, tenantId: string, where = 'true'): Promise<string> {
  return String(await db.value(`SELECT id::text FROM ${table} WHERE tenant_id = $1 AND ${where} ORDER BY id LIMIT 1`, [tenantId]));
}

function tagOf(): string {
  return createHash('sha256').update(`${RUN}:${String(Date.now())}:${randomUUID()}`).digest('hex').slice(0, 6).toUpperCase();
}

const PDF = (label: string): Buffer => Buffer.from(`%PDF-1.4\n% ${label}\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n`, 'latin1');

/** Store a small PDF in the vault the way the vault's form does: a presigned post, then the registration. */
export async function storeDocument(as: Actor, entityType: string, entityId: string, fileName: string, projectId?: string): Promise<{ id: string; objectKey: string }> {
  const bytes = PDF(fileName);
  const form = expectStatus(
    await as.post<{ objectKey: string; url: string; fields: Record<string, string> }>('/api/v1/workflow/documents/uploads', {
      fileName,
      contentType: 'application/pdf',
      sizeBytes: bytes.length,
    }),
    [200, 201],
    `start upload of ${fileName}`,
  );
  const body = new FormData();
  for (const [k, v] of Object.entries(form.fields)) body.append(k, v);
  body.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), fileName);
  const stored = await fetch(form.url, { method: 'POST', body });
  if (!stored.ok) throw new Error(`storage refused ${fileName}: ${String(stored.status)} ${(await stored.text()).slice(0, 200)}`);
  const doc = expectStatus(
    await as.post<{ id: string }>('/api/v1/workflow/documents', { objectKey: form.objectKey, entityType, entityId, fileName, ...(projectId === undefined ? {} : { projectId }) }),
    201,
    `register ${fileName}`,
  );
  return { id: doc.id, objectKey: form.objectKey };
}

async function step<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw new Error(`building the isolation world, at "${what}": ${error instanceof Error ? error.message : String(error)}`);
  }
}

interface Common {
  readonly tenant: Tenant;
  readonly ctx: Ctx;
  readonly admin: Actor;
  readonly strong: Actor;
  readonly proc: Actor;
  readonly finance: Actor;
}

async function provisionSide(label: string, ctx: Ctx): Promise<Common & { strongEmail: string }> {
  const tenant = await provisionTenant(label, ['admin', 'proc', 'finance', 'director']);
  const adminEmail = tenant.users.admin;
  const procEmail = tenant.users.proc;
  const financeEmail = tenant.users.finance;
  if (adminEmail === undefined || procEmail === undefined || financeEmail === undefined) throw new Error(`${tenant.slug} lacks a login`);
  const admin = ctx.as(adminEmail);
  // the strongest login: every default role at once, and a role that may delete documents
  if (label.endsWith('b')) {
    expectStatus(await admin.post('/api/v1/identity/roles', { key: 'doc_deleter', label: 'Document deleter' }), [200, 201], 'create doc_deleter');
    expectStatus(await admin.put('/api/v1/identity/roles/doc_deleter/grants', { modules: ['documents'], actions: ['delete_document', 'see_all_projects'], expectedGrantsVersion: await grantsVersion(tenant.id, 'doc_deleter') }), [200, 204], 'grant doc_deleter');
  }
  const strongEmail = `strong.${tenant.slug}@regress.example`;
  await inviteStaff(apiAt(adminEmail, ctx.address), strongEmail, label.endsWith('b') ? [...STAFF_ROLES, 'doc_deleter'] : [...STAFF_ROLES], `strong ${tenant.slug}`);
  return { tenant, ctx, admin, strong: ctx.as(strongEmail), proc: ctx.as(procEmail), finance: ctx.as(financeEmail), strongEmail };
}

async function buildWorld(): Promise<World> {
  const tag = tagOf();
  const markerA = `ISO-A-${tag}`;
  const markerB = `ISO-B-${tag}`;
  const ctx = testCtx(`198.18.${String(250 + (Number(process.env['TEST_PARALLEL_INDEX'] ?? '0') % 5))}.${String(1 + (Date.now() % 200))}`);
  const a = await step('provision A', () => provisionSide(`sec-iso-a`, ctx));
  const b = await step('provision B', () => provisionSide(`sec-iso-b`, ctx));
  const sideA = await step('build A', () => buildVictim(a, markerA, tag));
  const sideB = await step('build B', () => buildAttackerSide(b, markerB, tag));
  return { version: WORLD_VERSION, tag, markerA, markerB, a: sideA, b: sideB };
}

/** A project in progress, with a code and a name carrying the marker. */
async function makeProject(as: Actor, marker: string, tag: string, n: number): Promise<string> {
  const p = expectStatus(
    await as.post<{ id: string }>('/api/v1/projects', { code: `${tag}-P${String(n)}`, name: `${marker} project ${String(n)}`, clientName: `${marker} client`, originalValue: '500000000' }),
    201,
    'create project',
  );
  for (const state of ['won', 'in_progress']) expectStatus(await as.post(`/api/v1/projects/${p.id}/state`, { state }), 200, `project to ${state}`);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return p.id;
}

function line(description: string, qty: number, rate: string): Record<string, unknown> {
  return { description, hsnSac: '6809', quantityWhole: qty, quantityMillionths: 0, unitRate: rate, gstRate: 1800 };
}

/**
 * The id of a line of an APPROVED order for `quantity` units at `rate` paise (J-05, RPT-D-17): a receipt is recorded
 * against an order line and valued from its rate. Raised by procurement, approved by finance.
 */
async function approvedLineFor(proc: Actor, finance: Actor, vendorId: string | undefined, projectId: string | undefined, marker: string, quantity: number, rate: string): Promise<string> {
  const po = expectStatus(
    await proc.post<{ id: string; version: number }>('/api/v1/purchase-orders', { vendorId, projectId, lines: [line(`${marker} goods`, quantity, rate)] }),
    201,
    'order to receive against',
  );
  expectStatus(await proc.post(`/api/v1/purchase-orders/${po.id}/submit`, { expectedVersion: po.version }), 200, 'submit the order to receive against');
  expectStatus(await finance.post(`/api/v1/purchase-orders/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) }), 200, 'approve the order to receive against');
  return String(await db.value(`SELECT id::text FROM procurement.purchase_order_lines WHERE purchase_order_id = $1 ORDER BY line_no LIMIT 1`, [po.id]));
}

async function buildVictim(c: Common & { strongEmail: string }, marker: string, tag: string): Promise<Side> {
  const { tenant, strong, admin, proc, finance, ctx } = c;
  const ids: Record<string, string> = {};
  const vals: Record<string, string> = {};
  const today = todayIST();
  const seed = `${tenant.slug}:company`;

  await step('company, statutory values', async () => {
    expectStatus(await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), gstin: gstin(seed), pan: pan(seed), cin: '', tan: 'BLRN12345C' }), 200, 'company');
    const loaded = await admin.post('/api/v1/settings/tax/statutory-values', {});
    if (![200, 201, 409].includes(loaded.status)) throw new Error(`statutory values ${String(loaded.status)} ${loaded.text.slice(0, 200)}`);
  });
  await step('trade package', async () => {
    ids['tradePackage'] = expectStatus(
      await admin.post<{ id: string }>('/api/v1/settings/trade-packages', { code: 'MEP', name: `${marker} MEP`, description: marker, sortOrder: 1 }),
      201,
      'trade package',
    ).id;
  });
  await step('vendor', async () => {
    const v = expectStatus(
      await strong.post<{ id: string }>('/api/v1/purchase-orders/vendors', { name: `${marker} vendor`, code: `${tag}-V1`, gstin: gstin(`${seed}:v`, '29', 'F'), pan: pan(`${seed}:v`, 'F') }),
      201,
      'vendor',
    );
    ids['vendor'] = v.id;
  });
  await step('projects', async () => {
    ids['project'] = await makeProject(strong, marker, tag, 1);
    ids['project2'] = await makeProject(strong, marker, tag, 2);
  });
  await step('boq', async () => {
    expectStatus(
      await strong.post(`/api/v1/projects/${idOf0(ids, 'project')}/boq`, {
        lines: [
          { section: 'Ceilings', itemNo: 1, description: `${marker} gypsum ceiling`, uom: 'sqm', quantityWhole: 120, quantityMillionths: 0, rate: '185000', costRate: '130000' },
          { section: 'Ceilings', itemNo: 2, description: `${marker} cove lighting`, uom: 'm', quantityWhole: 40, quantityMillionths: 0, rate: '95000' },
        ],
      }),
      [200, 201],
      'boq lines',
    );
    ids['boqItem'] = await firstId('projects.boq_items', tenant.id, `project_id = '${idOf0(ids, 'project')}'`);
    ids['boqItem2'] = String(
      await db.value(`SELECT id::text FROM projects.boq_items WHERE tenant_id = $1 AND id <> $2 ORDER BY id LIMIT 1`, [tenant.id, ids['boqItem']]),
    );
    await pastBoqApproval(idOf0(ids, 'project'));
  });
  await step('change orders', async () => {
    const co = expectStatus(
      await strong.post<{ id: string; version: number }>(`/api/v1/projects/${idOf0(ids, 'project')}/change-orders`, { projectId: ids['project'], number: 'CO-01', title: `${marker} extra scope`, costImpact: '1500000' }),
      201,
      'change order',
    );
    ids['changeOrder'] = co.id;
    expectStatus(await strong.post(`/api/v1/projects/${ids['project']}/change-orders/${co.id}/submit`, { expectedVersion: co.version }), 200, 'submit change order');
    await pastReview(co.id);
    vals['changeOrderVersion'] = String(await db.value(`SELECT version FROM projects.change_orders WHERE id = $1`, [co.id]));
  });
  await step('drawing', async () => {
    ids['drawing'] = expectStatus(
      await strong.post<{ id: string }>(`/api/v1/projects/${idOf0(ids, 'project')}/drawings`, { projectId: ids['project'], drawingNo: `${tag}-A101`, title: `${marker} plan`, category: 'interior', revision: 'A' }),
      201,
      'drawing',
    ).id;
  });
  await step('estimation item', async () => {
    ids['estimationItem'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/projects/estimation/items', { itemName: `${marker} partition`, trade: 'MEP', uom: 'sqm', materialCost: '40000', labourCost: '12000', equipmentCost: '3000', overheadBp: 1000, marginBp: 1500 }),
      201,
      'estimation item',
    ).id;
  });
  await step('takeoff', async () => {
    const sheet = expectStatus(await strong.post<{ id: string; version: number }>(`/api/v1/projects/${idOf0(ids, 'project')}/takeoff`, { projectId: ids['project'], title: `${marker} takeoff`, floorName: 'Level 2' }), 201, 'takeoff sheet');
    ids['takeoffSheet'] = sheet.id;
    expectStatus(
      await strong.put(`/api/v1/projects/${ids['project']}/takeoff/${sheet.id}/items`, { items: [{ description: `${marker} skirting`, uom: 'm', quantityWhole: 30, quantityMillionths: 0 }], expectedVersion: sheet.version }),
      [200, 201],
      'takeoff items',
    );
  });
  await step('purchase orders', async () => {
    const po1 = expectStatus(
      await proc.post<{ id: string; version: number; number: string }>('/api/v1/purchase-orders', { vendorId: ids['vendor'], projectId: ids['project'], lines: [line(`${marker} LED panel`, 10, '500000')] }),
      201,
      'po1',
    );
    ids['po'] = po1.id;
    vals['poNumber'] = po1.number;
    expectStatus(await proc.post(`/api/v1/purchase-orders/${po1.id}/submit`, { expectedVersion: po1.version }), 200, 'submit po1');
    expectStatus(await finance.post(`/api/v1/purchase-orders/${po1.id}/approve`, { expectedVersion: await orderVersion(po1.id) }), 200, 'approve po1');
    const po2 = expectStatus(
      await proc.post<{ id: string; version: number }>('/api/v1/purchase-orders', { vendorId: ids['vendor'], projectId: ids['project'], lines: [line(`${marker} drawer unit`, 4, '250000')] }),
      201,
      'po2',
    );
    ids['po2'] = po2.id;
    expectStatus(await proc.post(`/api/v1/purchase-orders/${po2.id}/submit`, { expectedVersion: po2.version }), 200, 'submit po2');
    vals['po2Version'] = String(await db.value(`SELECT version FROM procurement.purchase_orders WHERE id = $1`, [po2.id]));
    vals['poVersion'] = String(await db.value(`SELECT version FROM procurement.purchase_orders WHERE id = $1`, [po1.id]));
    expectStatus(await strong.post(`/api/v1/purchase-orders/${po1.id}/document`), [200, 202], 'render the order document');
    expectStatus(await strong.post(`/api/v1/records/purchase_order/${po1.id}/comments`, { body: `${marker} comment` }), [200, 201], 'comment');
  });
  await step('rate contract', async () => {
    ids['rateContract'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/purchase-orders/rate-contracts', {
        vendorId: ids['vendor'],
        number: `RC-${tag}`,
        title: `${marker} rates`,
        status: 'active',
        items: [{ tradeCode: 'MEP', description: `${marker} conduit`, uom: 'm', contractRate: '98760', validFrom: isoDate(-30), validTo: isoDate(300) }],
      }),
      201,
      'rate contract',
    ).id;
  });
  await step('stock', async () => {
    const location = expectStatus(await strong.post<{ id: string }>('/api/v1/purchase-orders/stock/locations', { name: `${marker} store`, kind: 'store' }), 201, 'stock location');
    ids['stockLocation'] = location.id;
    vals['warehouse'] = `${marker} store`;
    // a second place to move stock to, so a transfer from A's place to A's other place is a valid request
    vals['warehouse2'] = `${marker} store 2`;
    ids['stockLocation2'] = expectStatus(await strong.post<{ id: string }>('/api/v1/purchase-orders/stock/locations', { name: vals['warehouse2'], kind: 'store' }), 201, 'second stock location').id;
    ids['stockItem'] = expectStatus(await strong.post<{ id: string }>('/api/v1/purchase-orders/stock/items', { name: `${marker} cement`, uom: 'bag', reorderWhole: 5 }), 201, 'stock item').id;
    expectStatus(
      await strong.post('/api/v1/purchase-orders/stock/receipts', { stockItemId: ids['stockItem'], warehouse: vals['warehouse'], quantityWhole: 20, quantityMillionths: 0, purchaseOrderLineId: await approvedLineFor(proc, finance, ids['vendor'], ids['project'], marker, 20, '45000'), checkedIn: false, reference: marker }),
      [200, 201, 204],
      'stock receipt at the gate',
    );
    ids['receipt'] = String(await db.value(`SELECT id::text FROM procurement.stock_movements WHERE tenant_id = $1 ORDER BY id LIMIT 1`, [tenant.id]));
  });
  await step('retention, vendor login, bill', async () => {
    expectStatus(await finance.post('/api/v1/purchase-orders/retention', { purchaseOrderId: ids['po'], retentionRateBp: 500 }), [200, 201], 'retention');
    ids['retention'] = await firstId('procurement.retention_holdings', tenant.id);
    const login = await portalLogin(tenant, 'vendor', idOf0(ids, 'vendor'), `${marker} vendor login`);
    vals['vendorLogin'] = login.email;
    ids['vendorLogin'] = login.principalId;
    await acceptOrder(login.email, ids['po'] ?? '');
    const bill = expectStatus(
      await ctx.as(login.email).post<{ id: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: ids['po'], billNumber: `${tag}-B1`, amountClaimed: '5900000', narrative: marker }, idemKey(`sec-b-bill.${tag}`)),
      201,
      'vendor bill',
    );
    ids['bill'] = bill.id;
  });
  await step('bill acknowledged and paid, order accepted', async () => {
    expectStatus(await finance.post(`/api/v1/purchase-orders/bills/${ids['bill']}/acknowledge`, { taxableAmount: '5000000', gstAmount: '900000', dueOn: isoDate(30) }), 200, 'acknowledge the bill');
    await pastPaymentChain(ids['bill'] ?? '');
    expectStatus(await finance.post(`/api/v1/money/bills/${ids['bill']}/pay`, { paidOn: today, reference: `NEFT ${tag}` }, idemKey(`sec-b-pay.${tag}`)), 201, 'pay the bill');
    ids['vendorPayment'] = await firstId('finance.vendor_payments', tenant.id);
    expectStatus(await ctx.as(vals['vendorLogin'] ?? '').post(`/api/v1/portal/vendor/orders/${ids['po']}/acceptance`, { decision: 'accepted', remarks: `${marker} accepted` }), [200, 201], 'accept the order');
    ids['acceptance'] = await firstId('procurement.purchase_order_acceptances', tenant.id);
  });
  await step('client invoice', async () => {
    const invoice = expectStatus(
      await finance.post<{ id: string }>(
        '/api/v1/money/client-invoices',
        { projectId: ids['project'], invoiceDate: today, expectedOn: isoDate(30), certifiedOn: null, description: `${marker} RA bill 1`, taxableAmount: '10000000', placeOfSupply: '29', clientGstin: null },
        idemKey(`sec-b-invoice.${tag}`),
      ),
      201,
      'client invoice',
    );
    ids['invoice'] = invoice.id;
    expectStatus(await finance.post(`/api/v1/money/client-invoices/${invoice.id}/receipts`, { receivedOn: today, amount: '2000000', reference: `UTR ${tag}` }, idemKey(`sec-b-receipt.${tag}`)), 201, 'receipt');
  });
  await step('leads', async () => {
    const mk = async (n: number): Promise<string> =>
      expectStatus(
        await strong.post<{ id: string }>('/api/v1/projects/leads', { clientName: `${marker} prospect ${String(n)}`, contactName: 'Meenakshi Pillai', stage: 'lead', estimatedValue: '40000000', probabilityPct: 20, projectType: 'Office fitout', city: 'Pune' }),
        201,
        `lead ${String(n)}`,
      ).id;
    ids['lead'] = await mk(1);
    ids['lead2'] = await mk(2);
    expectStatus(await strong.post(`/api/v1/projects/leads/${ids['lead']}/contacts`, { name: `${marker} contact`, designation: 'Facilities manager', isPrimary: true }), 201, 'lead contact');
    ids['leadContact'] = await firstId('projects.lead_contacts', tenant.id);
    expectStatus(await strong.post(`/api/v1/projects/leads/${ids['lead']}/activities`, { kind: 'call', summary: `${marker} call`, occurredOn: today }), 201, 'lead activity');
    // a third prospect, the same client written twice, folded into the first
    ids['lead3'] = await mk(3);
    expectStatus(await strong.post(`/api/v1/projects/leads/${ids['lead']}/merge`, { secondaryId: ids['lead3'] }), [200, 201], 'merge a duplicate lead');
    ids['leadMerge'] = await firstId('projects.lead_merges', tenant.id);
    // the second prospect won and handed over to a project
    const second = await db.value<number>(`SELECT version FROM projects.leads WHERE id = $1`, [ids['lead2']]);
    const handed = expectStatus(
      await strong.post<{ projectId: string; handoverId: string }>(`/api/v1/projects/leads/${ids['lead2']}/handover`, {
        code: `${tag}-H1`,
        name: `${marker} handed-over project`,
        scopeConfirmed: true,
        commercialsConfirmed: true,
        loiReceived: false,
        expectedVersion: Number(second),
      }),
      [200, 201],
      'hand a lead over',
    );
    // ADR-0018: the scoped logins work on it as members
    await teamUp(handed.projectId);
    ids['leadHandover'] = handed.handoverId;
    ids['handedOverProject'] = handed.projectId;
  });
  await step('team, task, view, role', async () => {
    ids['procPrincipal'] = await principalId(tenant.id, proc.cred);
    expectStatus(await strong.post(`/api/v1/projects/${ids['project']}/team`, { principalId: ids['procPrincipal'], designation: 'Site lead' }), 201, 'team member');
    ids['task'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/workflow/tasks', { title: `${marker} task`, assignedTo: ids['procPrincipal'], projectId: ids['project'], entityType: 'project', entityId: ids['project'], dueDate: isoDate(3), priority: 'medium' }),
      201,
      'task',
    ).id;
    ids['view'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/shell/views', { listKey: 'projects', name: `${marker} view`, shared: false, criteria: {}, columns: null }),
      [200, 201],
      'saved view',
    ).id;
    expectStatus(await admin.post('/api/v1/identity/roles', { key: 'iso_a_only', label: `${marker} role` }), [200, 201], 'custom role');
    expectStatus(await admin.put('/api/v1/identity/roles/iso_a_only/grants', { modules: ['dashboard'], actions: [], expectedGrantsVersion: await grantsVersion(tenant.id, 'iso_a_only') }), [200, 204], 'role grants');
  });
  await step('document', async () => {
    const doc = await storeDocument(strong, 'project', idOf0(ids, 'project'), `${marker} agreement.pdf`, ids['project']);
    ids['document'] = doc.id;
    vals['objectKey'] = doc.objectKey;
    // a declaration applies only to a vendor deducted under 194C, and its evidence has to be a document registered against the vendor itself
    expectStatus(
      await strong.put(`/api/v1/purchase-orders/vendors/${idOf0(ids, 'vendor')}/tds-profile`, { expectedVersion: await vendorVersion(idOf0(ids, 'vendor')), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'firm' }),
      200,
      'vendor tds profile',
    );
    const evidence = await storeDocument(strong, 'vendor', idOf0(ids, 'vendor'), `${marker} transporter declaration.pdf`);
    expectStatus(
      await strong.post(`/api/v1/purchase-orders/vendors/${idOf0(ids, 'vendor')}/transporter-declarations`, {
        financialYear: '2026-27',
        declaredOn: today,
        goodsCarriageConfirmed: true,
        evidenceDocumentId: evidence.id,
      }),
      201,
      'transporter declaration',
    );
    ids['transporterDeclaration'] = await firstId('procurement.transporter_declarations', tenant.id);
  });
  await step('site operations', async () => {
    ids['imprest'] = expectStatus(await strong.post<{ id: string }>('/api/v1/siteops/imprest', { projectId: ids['project'], purpose: `${marker} imprest`, amountRequested: '2500000' }), 201, 'imprest').id;
    ids['recce'] = expectStatus(await strong.post<{ id: string }>('/api/v1/siteops/recces', { projectId: ids['project'], recceOn: today, observations: marker }), 201, 'recce').id;
    ids['issue'] = expectStatus(await strong.post<{ id: string }>('/api/v1/siteops/issues', { projectId: ids['project'], title: `${marker} cracked glazing`, severity: 'major' }), 201, 'site issue').id;
    ids['dailyReport'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/siteops/daily-reports', {
        projectId: ids['project'],
        reportDate: today,
        notes: `${marker} progress`,
        manpower: [{ floor: 'Level 2', trade: `${marker} carpentry`, headCount: 6 }],
      }),
      201,
      'daily report',
    ).id;
    ids['measurement'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/siteops/measurements', {
        projectId: ids['project'],
        boqItemId: ids['boqItem'],
        description: `${marker} ceiling measured`,
        quantityWhole: 118,
        quantityMillionths: 0,
        uom: 'sqm',
        signedByClient: 'Client PM',
        measuredOn: today,
      }),
      201,
      'measurement',
    ).id;
  });
  await step('design-build', async () => {
    const p = idOf0(ids, 'project');
    const brief = expectStatus(
      await strong.put<{ id: string }>(`/api/v1/design-build/brief/projects/${p}`, { ...(await briefRead(p)), engagementType: 'Design and build', scopeSummary: marker, budgetMinPaise: '100000000', budgetMaxPaise: '200000000' }),
      [200, 201],
      'brief',
    );
    ids['brief'] = brief.id;
    expectStatus(await strong.post(`/api/v1/design-build/brief/${brief.id}/statements`, { kind: 'assumption', body: `${marker} statement` }), 201, 'statement');
    ids['statement'] = await firstId('projects.brief_statements', tenant.id);
    expectStatus(await strong.put(`/api/v1/design-build/brief/${brief.id}/rooms`, { roomName: `${marker} reception`, areaSqft: 800 }), [200, 201], 'room');
    ids['room'] = await firstId('projects.brief_rooms', tenant.id);
    ids['deliverable'] = expectStatus(await strong.post<{ id: string }>(`/api/v1/design-build/deliverables/projects/${p}`, { name: `${marker} concept board`, stage: 'concept' }), 201, 'deliverable').id;
    ids['selection'] = expectStatus(
      await strong.post<{ id: string }>(`/api/v1/design-build/selections/projects/${p}`, { itemName: `${marker} desk`, roomLabel: 'Open plan', category: 'Loose furniture', unitPricePaise: '4280000', quantity: 6 }),
      201,
      'selection',
    ).id;
    expectStatus(await strong.post(`/api/v1/design-build/selections/${ids['selection']}/decide`, { decision: 'approved' }), [200, 201], 'approve the selection');
    ids['substitution'] = expectStatus(await strong.post<{ id: string }>(`/api/v1/design-build/selections/${ids['selection']}/substitutions`, { proposedSpec: `${marker} alternative desk`, reason: 'lead time' }), 201, 'substitution').id;
    expectStatus(await strong.put(`/api/v1/design-build/agreement/projects/${p}`, { engagementType: 'Design and build', contractValuePaise: '300000000', notes: marker }), [200, 201], 'agreement');
    expectStatus(
      await strong.put(`/api/v1/design-build/agreement/projects/${p}/stages`, {
        expectedStagesVersion: await stagesVersion(p),
        stages: [
          { name: 'On signing', trigger: 'Signed', shareBp: 4000 },
          { name: 'Handover', trigger: 'Handed over', shareBp: 6000 },
        ],
      }),
      [200, 201],
      'agreement stages',
    );
    ids['agreementStage'] = await firstId('projects.agreement_stages', tenant.id);
    expectStatus(await strong.post<{ id: string }>(`/api/v1/design-build/joinery/projects/${p}`, { name: `${marker} wardrobe`, roomLabel: 'Master bedroom', workshop: 'Bhiwandi' }), 201, 'joinery package');
    ids['joineryStage'] = await firstId('projects.joinery_stages', tenant.id);
    ids['milestone'] = expectStatus(
      await strong.post<{ id: string }>(`/api/v1/design-build/milestones/projects/${p}`, { name: `${marker} ceiling grid`, trade: 'Ceilings', plannedStart: isoDate(-3), plannedFinish: isoDate(10) }),
      201,
      'milestone',
    ).id;
    ids['handoverItem'] = expectStatus(await strong.post<{ id: string }>(`/api/v1/design-build/handover/projects/${p}/items`, { kind: 'snag', description: `${marker} paint touch-up`, severity: 'minor' }), 201, 'handover item').id;
    ids['warranty'] = expectStatus(await strong.post<{ id: string }>(`/api/v1/design-build/warranty/projects/${p}`, { title: `${marker} door closer`, category: 'Hardware' }), 201, 'warranty case').id;
    ids['timesheet'] = expectStatus(await strong.post<{ id: string }>(`/api/v1/design-build/timesheets/projects/${p}`, { workDate: today, minutes: 90, description: marker }), 201, 'timesheet').id;
    expectStatus(await strong.post(`/api/v1/design-build/deliverables/${ids['deliverable']}/submit`), [200, 201], 'submit the deliverable');
    ids['clientDecision'] = expectStatus(
      await strong.post<{ id: string }>(`/api/v1/design-build/client-actions/projects/${p}`, { subjectKind: 'deliverable', subjectId: ids['deliverable'], decision: 'approved', channel: 'email', saidBy: 'Client PM', decidedOn: today }),
      201,
      'client decision',
    ).id;
  });
  await step('handover issued', async () => {
    expectStatus(await strong.post(`/api/v1/design-build/handover/projects/${idOf0(ids, 'project')}/issue`, { notes: marker }), [200, 201], 'issue a handover');
    ids['handoverRecord'] = await firstId('projects.handover_records', tenant.id);
  });
  await step('settings and one person own state', async () => {
    expectStatus(await admin.put('/api/v1/settings/tax-setup', { expectedVersion: await taxSetupVersion(tenant.id), worksContractBundling: false, transporterPanDeclared: true }), 200, 'tax setup');
    expectStatus(await admin.put('/api/v1/settings/terminology', { read: await terminologyRead(tenant.id), vendor: 'Supplier' }), 200, 'terminology');
    expectStatus(await admin.put('/api/v1/settings/operational', { expectedVersion: await operationalVersion(tenant.id), poTerms: `${marker} terms`, crmStaleDays: 30 }), 200, 'operational defaults');
    expectStatus(await strong.patch('/api/v1/shell/preferences', { singleKeyShortcuts: true }), 200, 'preferences');
    expectStatus(
      await strong.post('/api/v1/shell/history', { kind: 'project', id: idOf0(ids, 'project'), title: `${marker} project`, subtitle: '', href: `/projects/${idOf0(ids, 'project')}`, projectId: ids['project'] }),
      [200, 201, 204],
      'record a project as opened',
    );
  });
  await step('notification', async () => {
    const inbox = expectStatus(await finance.get<{ items: Array<{ id: string }> }>('/api/v1/notifications'), 200, 'finance inbox');
    const first = inbox.items[0];
    if (first === undefined) throw new Error('submitting a purchase order left finance with no notification');
    ids['notification'] = first.id;
  });
  await step('settle the document renders', async () => {
    // PO documents are rendered by the worker: let it finish, so a later hash of jobs.document_renders is stable.
    // The state CHECK allows queued, rendering, rendered and failed; the last two are final.
    const until = Date.now() + 60_000;
    for (;;) {
      const open = Number(await db.value(`SELECT count(*)::int FROM jobs.document_renders WHERE tenant_id = $1 AND state NOT IN ('rendered','failed')`, [tenant.id]));
      if (open === 0) break;
      if (Date.now() > until) throw new Error(`${String(open)} document render(s) of ${tenant.slug} still not rendered or failed after 60 s: the worker is not running, and a later hash of jobs.document_renders would not be stable`);
      await sleep(1_000);
    }
  });
  ids['principalStrong'] = await principalId(tenant.id, c.strongEmail);
  ids['principalAdmin'] = await principalId(tenant.id, admin.cred);
  return { tenant, admin: admin.cred, strong: c.strongEmail, proc: proc.cred, finance: finance.cred, ids, vals };
}

function idOf0(ids: Record<string, string>, key: string): string {
  const v = ids[key];
  if (v === undefined) throw new Error(`world build: no ${key} yet`);
  return v;
}

async function buildAttackerSide(c: Common & { strongEmail: string }, marker: string, tag: string): Promise<Side> {
  const { tenant, strong, admin, proc, finance, ctx } = c;
  const ids: Record<string, string> = {};
  const vals: Record<string, string> = {};
  const seed = `${tenant.slug}:company`;
  await step('B company, statutory values', async () => {
    expectStatus(await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), gstin: gstin(seed), pan: pan(seed), cin: '', tan: 'BLRN12345C' }), 200, 'company');
    const loaded = await admin.post('/api/v1/settings/tax/statutory-values', {});
    if (![200, 201, 409].includes(loaded.status)) throw new Error(`statutory values ${String(loaded.status)} ${loaded.text.slice(0, 200)}`);
  });
  await step('B trade package', async () => {
    expectStatus(await admin.post('/api/v1/settings/trade-packages', { code: 'MEP', name: `${marker} MEP`, sortOrder: 1 }), 201, 'trade package');
  });
  await step('B vendor, project, lead, order', async () => {
    ids['vendor'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/purchase-orders/vendors', { name: `${marker} vendor`, code: `${tag}-W1`, gstin: gstin(`${seed}:v`, '29', 'F'), pan: pan(`${seed}:v`, 'F') }),
      201,
      'vendor',
    ).id;
    ids['project'] = await makeProject(strong, marker, tag, 1);
    ids['lead'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/projects/leads', { clientName: `${marker} prospect`, stage: 'lead', estimatedValue: '10000000', probabilityPct: 10 }),
      201,
      'lead',
    ).id;
    const po = expectStatus(
      await proc.post<{ id: string; version: number }>('/api/v1/purchase-orders', { vendorId: ids['vendor'], projectId: ids['project'], lines: [line(`${marker} socket`, 5, '120000')] }),
      201,
      'order',
    );
    ids['po'] = po.id;
    expectStatus(await proc.post(`/api/v1/purchase-orders/${po.id}/submit`, { expectedVersion: po.version }), 200, 'submit order');
    expectStatus(await finance.post(`/api/v1/purchase-orders/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) }), 200, 'approve order');
    expectStatus(
      await strong.post(`/api/v1/projects/${ids['project']}/boq`, { lines: [{ section: 'Walls', itemNo: 1, description: `${marker} paint`, uom: 'sqm', quantityWhole: 50, quantityMillionths: 0, rate: '9000', costRate: '6500' }] }),
      [200, 201],
      'boq',
    );
    await pastBoqApproval(ids['project'] ?? '');
    ids['boqItem'] = await firstId('projects.boq_items', tenant.id);
    const co = expectStatus(
      await strong.post<{ id: string; version: number }>(`/api/v1/projects/${ids['project']}/change-orders`, { projectId: ids['project'], number: 'CO-01', title: `${marker} scope`, costImpact: '100000' }),
      201,
      'co',
    );
    ids['changeOrder'] = co.id;
    ids['procPrincipal'] = await principalId(tenant.id, proc.cred);
  });
  await step('B records the controls of T-SEC-223..233 use', async () => {
    // each control repeats an attack's request with B's own ids, so a refusal of the attack is shown not to be a malformed body
    ids['project2'] = await makeProject(strong, marker, tag, 2);
    ids['vendor2'] = expectStatus(
      await strong.post<{ id: string }>('/api/v1/purchase-orders/vendors', { name: `${marker} vendor 2`, code: `${tag}-W2`, gstin: gstin(`${seed}:v2`, '29', 'F'), pan: pan(`${seed}:v2`, 'F') }),
      201,
      'second vendor',
    ).id;
    vals['warehouse'] = `${marker} store`;
    vals['warehouse2'] = `${marker} store 2`;
    ids['stockLocation'] = expectStatus(await strong.post<{ id: string }>('/api/v1/purchase-orders/stock/locations', { name: vals['warehouse'], kind: 'store' }), 201, 'stock location').id;
    ids['stockLocation2'] = expectStatus(await strong.post<{ id: string }>('/api/v1/purchase-orders/stock/locations', { name: vals['warehouse2'], kind: 'store' }), 201, 'second stock location').id;
    ids['stockItem'] = expectStatus(await strong.post<{ id: string }>('/api/v1/purchase-orders/stock/items', { name: `${marker} cement`, uom: 'bag', reorderWhole: 5 }), 201, 'stock item').id;
    expectStatus(
      await strong.post('/api/v1/purchase-orders/stock/receipts', { stockItemId: ids['stockItem'], warehouse: vals['warehouse'], quantityWhole: 500, quantityMillionths: 0, purchaseOrderLineId: await approvedLineFor(proc, finance, ids['vendor'], ids['project'], marker, 500, '45000'), checkedIn: true, reference: marker }),
      [200, 201, 204],
      'stock receipt, checked in',
    );
  });
  await step('B portal logins', async () => {
    const client = await portalLogin(tenant, 'client', idOf0(ids, 'project'), `${marker} client login`);
    ids['clientLogin'] = client.principalId;
    vals['clientLogin'] = client.email;
    const vendor = await portalLogin(tenant, 'vendor', idOf0(ids, 'vendor'), `${marker} vendor login`);
    ids['vendorLoginPrincipal'] = vendor.principalId;
    vals['vendorLogin'] = vendor.email;
  });
  void ctx;
  ids['principalStrong'] = await principalId(tenant.id, c.strongEmail);
  return { tenant, admin: admin.cred, strong: c.strongEmail, proc: proc.cred, finance: finance.cred, ids, vals };
}

// ---------------------------------------------------- fresh B records --

/** A name no other run or call has used. */
function unique(prefix: string): string {
  return `${prefix}-${randomUUID().slice(0, 8).toUpperCase()}`;
}

/**
 * Records of B's, new on every call, for the controls of T-SEC-223..233: a control that is allowed to create the same
 * thing every run (one daily report a day, one retention per order, one link per vendor) needs a parent no earlier run
 * has used, or it answers 409 the second time and says nothing.
 */
export async function freshProject(w: World, ctx: Ctx): Promise<string> {
  return makeProject(ctx.as(w.b.strong), w.markerB, unique('C'), 1);
}

export async function freshVendor(w: World, ctx: Ctx): Promise<string> {
  const code = unique('CV');
  return expectStatus(
    await ctx.as(w.b.strong).post<{ id: string }>('/api/v1/purchase-orders/vendors', { name: `${w.markerB} ${code}`, code, gstin: gstin(code, '29', 'F'), pan: pan(code, 'F') }),
    201,
    'a fresh vendor of B',
  ).id;
}

/** An order of B's through submission and approval, ready for a retention. */
export async function freshApprovedPo(w: World, ctx: Ctx): Promise<string> {
  const po = expectStatus(
    await ctx.as(w.b.proc).post<{ id: string; version: number }>('/api/v1/purchase-orders', { vendorId: idOf(w.b, 'vendor'), projectId: idOf(w.b, 'project'), lines: [line(`${w.markerB} fresh`, 2, '100000')] }),
    201,
    'a fresh order of B',
  );
  expectStatus(await ctx.as(w.b.proc).post(`/api/v1/purchase-orders/${po.id}/submit`, { expectedVersion: po.version }), 200, 'submit it');
  expectStatus(await ctx.as(w.b.finance).post(`/api/v1/purchase-orders/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) }), 200, 'approve it');
  return po.id;
}

// ------------------------------------------------------------- isolation --

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Every id A holds, to look for in what B is told. */
export function victimIds(w: World): string[] {
  return [...new Set([w.a.tenant.id, ...Object.values(w.a.ids)].filter((v) => new RegExp(`^${UUID.source}$`, 'i').test(v)))];
}

const TABLE = /^[a-z_]+\.[a-z_]+$/;

export interface Snapshot {
  readonly a: Readonly<Record<string, string>>;
  readonly b: Readonly<Record<string, number>>;
}

/** A's rows in each table hashed (byte-identical means the same hash), and B's rows counted. RLS is bypassed: the db helper is the superuser. */
export async function snapshot(w: World, tables: readonly string[]): Promise<Snapshot> {
  const a: Record<string, string> = {};
  const b: Record<string, number> = {};
  for (const t of tables) {
    if (!TABLE.test(t)) throw new Error(`not a table name: ${t}`);
    const exists = await db.value<string | null>(`SELECT to_regclass($1)::text`, [t]);
    if (exists === null) throw new Error(`the plan names ${t}, which does not exist in this database (a wrong test, not a product answer)`);
    const hasTenant = await db.value<boolean>(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = split_part($1, '.', 1) AND table_name = split_part($1, '.', 2) AND column_name = 'tenant_id')`, [t]);
    if (!hasTenant) throw new Error(`${t} has no tenant_id column`);
    const hash = await db.value<string>(`SELECT md5(coalesce(string_agg(t::text, E'\\n' ORDER BY t::text), '')) || ':' || count(*)::text FROM ${t} t WHERE tenant_id = $1`, [w.a.tenant.id]);
    a[t] = hash;
    b[t] = Number(await db.value(`SELECT count(*)::int FROM ${t} WHERE tenant_id = $1`, [w.b.tenant.id]));
  }
  return { a, b };
}

export interface Call {
  readonly label: string;
  readonly method: Method;
  readonly path: string;
  readonly body?: unknown;
  /** Who calls, when it is not B's strongest login. */
  readonly cred?: string;
  /** Sent as `Idempotency-Key`. */
  readonly key?: string;
}

/** Swap every id of A's for a fresh random one, in a string. */
function swapIds(text: string, map: Map<string, string>): string {
  let out = text;
  for (const [from, to] of map) out = out.split(from).join(to);
  return out;
}

/** The part of an answer that must not tell a foreign id from none: its status, its error code and its message with ids blanked. */
export function shapeOf(res: ApiResponse): string {
  if (res.status < 300) return String(res.status);
  const body = res.body as { code?: unknown; message?: unknown } | null;
  const code = typeof body === 'object' && body !== null && typeof body.code === 'string' ? body.code : '';
  const message = typeof body === 'object' && body !== null && typeof body.message === 'string' ? body.message : res.text;
  return `${String(res.status)} ${code} ${message.replace(UUID, '<id>').replace(/\d{6,}/g, '<n>')}`;
}

export interface IsolationResult {
  readonly statuses: Record<string, number>;
  readonly twinStatuses: Record<string, number>;
  readonly shapes: Record<string, string>;
  readonly twinShapes: Record<string, string>;
  readonly texts: Record<string, string>;
  /** The bodies of the twin calls, to hold a 200 answer to A's ids against the one a missing id gets. */
  readonly twinTexts: Record<string, string>;
  readonly before: Snapshot;
  readonly after: Snapshot;
}

/**
 * Make each call as B with A's ids, and again with those ids swapped for random
 * ones, around a hash of A's rows (and a count of B's) in `tables`.
 */
export async function probe(w: World, ctx: Ctx, tables: readonly string[], calls: readonly Call[]): Promise<IsolationResult> {
  const before = await snapshot(w, tables);
  const map = new Map(victimIds(w).map((id) => [id, randomUUID()] as const));
  const statuses: Record<string, number> = {};
  const twinStatuses: Record<string, number> = {};
  const shapes: Record<string, string> = {};
  const twinShapes: Record<string, string> = {};
  const texts: Record<string, string> = {};
  const twinTexts: Record<string, string> = {};
  for (const call of calls) {
    const actor = ctx.as(call.cred ?? w.b.strong);
    const res = await actor.call(call.method, call.path, call.body, call.key);
    const twin = await actor.call(
      call.method,
      swapIds(call.path, map),
      call.body === undefined ? undefined : (JSON.parse(swapIds(JSON.stringify(call.body), map)) as unknown),
      call.key === undefined ? undefined : `${call.key}.twin`,
    );
    statuses[call.label] = res.status;
    twinStatuses[call.label] = twin.status;
    shapes[call.label] = shapeOf(res);
    twinShapes[call.label] = shapeOf(twin);
    texts[call.label] = res.text;
    twinTexts[call.label] = twin.text;
  }
  const after = await snapshot(w, tables);
  return { statuses, twinStatuses, shapes, twinShapes, texts, twinTexts, before, after };
}

/** A body with its ids blanked: what a foreign id is told, held against what a missing id is told. */
const blankIds = (text: string): string => text.replace(UUID, '<id>');

/**
 * A 200 answer to A's ids (only a list-by-parent read may give one) must name
 * nothing of A's, and must be, ids blanked, the very body the twin call (ids
 * that exist nowhere) gets. The second half catches what a marker cannot: an
 * aggregate that counts or totals A's rows, or a state that is A's.
 */
export function expectSilent200(w: World, r: IsolationResult, labels: readonly string[]): void {
  for (const l of labels) {
    if (r.statuses[l] !== 200) continue;
    expect(noA(w, r.texts[l] ?? ''), `${l}: a 200 names nothing of A's`).toEqual({ marker: false, ids: [] });
    expect(blankIds(r.texts[l] ?? ''), `${l}: a 200 for A's ids is the body a missing id gets`).toEqual(blankIds(r.twinTexts[l] ?? ''));
  }
}

/**
 * The plan's expectation for an id-addressed call: 404 on every call, a foreign
 * id answered exactly as a missing one, and nothing changed. A list-by-parent
 * read given a foreign PROJECT id (`lists`) may instead answer 200, provided it
 * is the body a project that exists nowhere gets and names nothing of A's.
 */
export function expectNotFound(w: World, r: IsolationResult, labels: readonly string[], lists: readonly string[] = []): void {
  const want = Object.fromEntries(labels.map((l) => [l, 404]));
  const got = Object.fromEntries(labels.map((l) => [l, lists.includes(l) && r.statuses[l] === 200 ? 404 : r.statuses[l]]));
  expect(got, "status of each call with A's ids").toEqual(want);
  expect(r.twinStatuses, 'status of each call with ids that exist nowhere').toEqual(r.statuses);
  expect(r.shapes, 'a foreign id is answered exactly as a missing one').toEqual(r.twinShapes);
  expectSilent200(w, r, lists);
  expect(r.after.a, "A's rows, hashed before and after").toEqual(r.before.a);
  expect(r.after.b, "B's row counts before and after").toEqual(r.before.b);
}

/**
 * CF-RG-43: a list under a lead (or a comment thread under a record) that does not exist, or that is another
 * tenant's, answers 200 `{"items":[]}` where the plan, and every other call on a record, answer 404
 * (`services/projects/src/api/routes.ts`: the `GET /leads/:leadId/merges`, `/contacts` and `/activities` handlers return
 * the list with no check that the lead exists; `services/host/src/api/comments.ts`: `GET /records/:entityType/:entityId/comments`
 * likewise). The plan's 200 allowance is for a list under a foreign PROJECT id, not a lead or a record id.
 */
export const SUBLIST_200 = 'CF-RG-43';

export interface Quirk {
  /** The logged (or to-be-logged) defect ID. */
  readonly id: string;
  /** The answers today, by call label, where they are not 404. */
  readonly statuses: Readonly<Record<string, number>>;
  /** Rows the calls themselves add to B, by table (the defect is that they are accepted at all). */
  readonly bAdds?: Readonly<Record<string, number>>;
  /** Calls the defect leaves answering 200: each must answer `{"items":[]}`, as a parent that exists nowhere does. */
  readonly emptyLists?: readonly string[];
}

/**
 * `expectNotFound` for a row with logged defects: while an ID is open the
 * answers it names must be exactly what the log says (and still nothing of A's
 * moved, a foreign id still answered as a missing one, and every 200 body
 * checked as `expectSilent200` checks it); once all are closed, the plan's 404.
 */
export async function expectNotFoundOrBug(w: World, r: IsolationResult, labels: readonly string[], quirks: Quirk | readonly Quirk[], lists: readonly string[] = []): Promise<void> {
  const all: readonly Quirk[] = Array.isArray(quirks) ? (quirks as readonly Quirk[]) : [quirks as Quirk];
  await bug(
    all.map((q) => q.id),
    {
      symptom: async () => {
        const open = all.filter((q) => isOpen(q.id));
        const today: Record<string, number> = Object.assign({}, ...open.map((q) => q.statuses));
        const got = Object.fromEntries(labels.map((l) => [l, lists.includes(l) && r.statuses[l] === 200 && today[l] === undefined ? 404 : r.statuses[l]]));
        expect(got, `status of each call with A's ids (${open.map((q) => q.id).join(', ')} open)`).toEqual({ ...Object.fromEntries(labels.map((l) => [l, 404])), ...today });
        expect(r.twinStatuses, 'status of each call with ids that exist nowhere').toEqual(r.statuses);
        expect(r.shapes, 'a foreign id is answered exactly as a missing one').toEqual(r.twinShapes);
        // every 200 is checked, whether the plan allows it (a list under a foreign project) or the defect is that it is given
        expectSilent200(w, r, labels);
        for (const l of open.flatMap((q) => q.emptyLists ?? [])) {
          expect(r.statuses[l], `${l} answers 200 today`).toBe(200);
          expect(JSON.parse(r.texts[l] ?? 'null') as unknown, `${l}: the empty list a missing parent gets`).toEqual({ items: [] });
        }
        expect(r.after.a, "A's rows, hashed before and after").toEqual(r.before.a);
        const adds: Record<string, number> = {};
        for (const q of open) for (const [t, n] of Object.entries(q.bAdds ?? {})) adds[t] = (adds[t] ?? 0) + n;
        const wantB = Object.fromEntries(Object.entries(r.before.b).map(([t, n]) => [t, n + (adds[t] ?? 0)]));
        expect(r.after.b, "B's row counts before and after").toEqual(wantB);
      },
      fixed: async () => {
        expectNotFound(w, r, labels, lists);
      },
    },
  );
}

/**
 * A reference to something of A's, in a body or a parent path: each call
 * answers the status pinned for it (what the API answers today, and so what
 * the test would notice changing), a foreign id is answered exactly as one that
 * exists nowhere, and no row in either tenant changed.
 */
export function expectRefused(r: IsolationResult, expected: Readonly<Record<string, number>>): void {
  const labels = Object.keys(expected);
  expect(Object.fromEntries(labels.map((l) => [l, r.statuses[l]])), "status of each call with A's ids").toEqual(expected);
  expect(r.twinStatuses, 'status of each call with ids that exist nowhere').toEqual(r.statuses);
  expect(r.shapes, 'a foreign id is answered exactly as one that exists nowhere').toEqual(r.twinShapes);
  expect(r.after.a, "A's rows, hashed before and after").toEqual(r.before.a);
  expect(r.after.b, "B's row counts before and after").toEqual(r.before.b);
}

/** `expectRefused` for a row with a logged defect: while it is open the calls it names answer as the log says. */
export async function expectRefusedOrBug(r: IsolationResult, expected: Readonly<Record<string, number>>, quirk: Quirk): Promise<void> {
  await bug(quirk.id, {
    symptom: async () => {
      expectRefused(r, { ...expected, ...quirk.statuses });
    },
    fixed: async () => {
      expectRefused(r, expected);
    },
  });
}

/** A request B makes with its own ids, shaped as the attack was: it must succeed, so the attack's refusal is not a malformed body. */
export interface Control {
  readonly label: string;
  readonly method: Method;
  readonly path: string;
  readonly body?: unknown;
  readonly key?: string;
  /** The exact status the request is answered. */
  readonly status: number;
  /** Who calls, when it is not B's strongest login. */
  readonly cred?: string;
  /** Put the world back around the call, so the control can run again on the cached world. */
  readonly before?: () => Promise<void>;
  readonly after?: () => Promise<void>;
}

export async function expectControls(w: World, ctx: Ctx, controls: readonly Control[]): Promise<void> {
  for (const c of controls) {
    await c.before?.();
    const res = await ctx.as(c.cred ?? w.b.strong).call(c.method, c.path, c.body, c.key);
    expect(res.status, `control "${c.label}" with B's own ids: ${res.text.slice(0, 240)}`).toBe(c.status);
    await c.after?.();
  }
}

/** Positive control: the same read as A's own login answers 200, so a 404 for B is not a typo in the path. */
export async function expectOwnerReads(ctx: Ctx, w: World, paths: readonly string[]): Promise<void> {
  const owner = ctx.as(w.a.strong);
  const got: Record<string, number> = {};
  for (const p of paths) got[p] = (await owner.get(p)).status;
  expect(got, "A's own login reads what B is refused").toEqual(Object.fromEntries(paths.map((p) => [p, 200])));
}

// ------------------------------------------------------------------ zip --

export interface ZipEntry {
  readonly name: string;
  readonly data: Buffer;
}

/** Read a zip (no zip64, stored or deflated), for opening an export. */
export function readZip(buf: Buffer): ZipEntry[] {
  let end = buf.length - 22;
  while (end >= 0 && buf.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('zip: no end of central directory');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('zip: malformed central directory');
    const method = buf.readUInt16LE(at + 10);
    const packedSize = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const extraLength = buf.readUInt16LE(at + 30);
    const commentLength = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const packed = buf.subarray(start, start + packedSize);
    out.push({ name, data: method === 8 ? inflateRawSync(packed) : Buffer.from(packed) });
  }
  return out;
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** `A` as a unit: the rows of the schemas a tenant owns, for the sweeps. */
export function noA(w: World, text: string): { marker: boolean; ids: string[] } {
  const found = victimIds(w).filter((id) => text.toLowerCase().includes(id.toLowerCase()));
  return { marker: text.includes(w.markerA), ids: found };
}
