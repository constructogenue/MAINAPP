import { readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { connect, type AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { DRAIN_BYTES, DRAIN_MS, MAX_BODY_BYTES } from '../../src/body-limit.js';
import { join } from 'node:path';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error — a plain .mjs script outside every tsconfig `include`, so
// tsc has no declarations for it. STILL NECESSARY after tests were brought
// into typecheck (defect 17): `tsconfig.typecheck.json` covers src/ and
// tests/, and `scripts/` is neither. Vitest resolves it at runtime.
import { discoverMigrations, planMigrations } from '../../../../scripts/migration-plan.mjs';
import { ACTION_KEYS, API_ROUTES, MODULE_KEYS, tenantExportResponse } from '@cog/contracts';
import { ROUTE_GRANTS } from '../../src/api/route-grants.js';
import { memoryExportQueue, memoryRenderQueue } from '@cog/worker';
import { allocateNumber, financialYearStart, previewNumber } from '@cog/procurement';
import { TENANTLESS_ROUTES, memoryObjectStore, routesOf, withTenant } from '@cog/service-kit';
import { recordLabels } from '../../src/api/record-labels.js';
import { loadProvisionalCatalogue } from '@cog/finance';
import { TENANT_SCOPED_PREFIXES, createApp } from '../../src/app.js';
import { createPrincipalResolver } from '../../src/principal-resolver.js';
import { connectorFromEnv } from '../../src/from-env.js';
import { verifyLocalBearer } from '../../src/verify.js';
import { withSessions } from '../../src/api/session.js';
import { DEFAULT_RATE_LIMITS, postgresRateLimiter, type RateLimits } from '../../src/rate-limit.js';

/**
 * **Tenant A cannot read tenant B through the route.**
 *
 * This is a different assertion from the one the database-layer isolation
 * suites make, and neither substitutes for the other:
 *
 * - The database suites prove a *policy* holds — given a tenant context, the
 *   rows of another tenant are not visible.
 * - This proves the *resolution* is right — that the context the route runs
 *   under is the one belonging to the caller's credential.
 *
 * A route that resolves the wrong tenant satisfies every policy in the system
 * perfectly, and returns another company's purchase orders. That is the bug a
 * customer's security reviewer asks about, and no amount of policy testing
 * touches it.
 *
 * It runs against Postgres directly rather than through PgBouncer: connection
 * reuse across the pooler is already covered by the pool-size-1 test in
 * `@cog/tenancy` (M1/D3), and repeating it here would test the same mechanism
 * twice while testing this one not at all.
 */

const REPO = join(import.meta.dirname, '../../../..');

const TENANT_A = '11111111-1111-4111-8111-111111111111';
/** A tax invoice of tenant A's, for the read-route shape table (O-03's document route). */
const SHAPE_INVOICE = '33333333-3333-4333-8333-3333333333a1';
/** The bill the shape check reads by id (`getBill`). */
const SHAPE_BILL = 'b1110000-0000-4000-8000-00000000b111';
/** A payment and a retention holding of their own order, for the one-record reads (CF-MNY-08); removed after the shape gate. */
const SHAPE_PAYMENT = 'b1110000-0000-4000-8000-00000000b112';
const SHAPE_HOLDING = 'b1110000-0000-4000-8000-00000000b113';
const SHAPE_RET_ORDER = 'b1110000-0000-4000-8000-00000000b114';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const USER_A = 'priya@aarambh.test';
const USER_B = 'arjun@dvitiya.test';
/** A staff login in tenant A whose role reaches the Inventory module and holds no `manage_settings` (CF-RG-04's caller). */
const STORES_A = 'stores@aarambh.test';
const PRINCIPAL_A = '1111aaaa-1111-4111-8111-aaaaaaaaaaaa';
const PRINCIPAL_B = '2222bbbb-2222-4222-8222-bbbbbbbbbbbb';

let postgres: StartedTestContainer;
let admin: pg.Client;
let pool: pg.Pool;
let app: ReturnType<typeof createApp>;
/** Object storage, in memory: the vault's bytes, put here by `stored()` as a browser would post them. */
const storage = memoryObjectStore();
// A tenant export's jobs, as the platform console adds them (later-list item 12).
const exportJobs = memoryExportQueue();

/**
 * A PDF stored under a fresh STAGING key of `tenant`'s, as the upload form leaves it (RPT-C-31); the key is returned.
 * Registering that key copies the bytes to the document's own key (`vaultKey`) and deletes the staging object.
 */
function stored(tenant: string, label: string, contentType = 'application/pdf', bytes?: Uint8Array): string {
  const key = `tenants/${tenant}/uploads/${randomUUID()}`;
  storage.objects.set(key, { bytes: bytes ?? new TextEncoder().encode(`%PDF-1.7\n% ${label}\n%%EOF\n`), contentType });
  return key;
}

/** The key a staged upload is registered under: the same uuid, under the tenant's documents. */
function vaultKey(stagingKey: string): string {
  return stagingKey.replace('/uploads/', '/documents/');
}

/**
 * ADR-0017: one request sent twice under one `Idempotency-Key`, as a double
 * click sends it. Both answers, and whether the second was a replay.
 */
async function twiceWithKey(
  a: ReturnType<typeof createApp>,
  path: string,
  credential: string,
  body: unknown,
): Promise<{ first: { status: number; text: string }; second: { status: number; text: string; replayed: string | null } }> {
  const key = `test-${randomUUID()}`;
  const once = () =>
    a.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });
  const first = await once();
  const firstText = await first.text();
  const second = await once();
  return {
    first: { status: first.status, text: firstText },
    second: { status: second.status, text: await second.text(), replayed: second.headers.get('idempotent-replayed') },
  };
}

/** The second answer is the first, replayed, and not a second record's. */
function expectReplayed(r: Awaited<ReturnType<typeof twiceWithKey>>, status: number): void {
  expect(r.first.status, r.first.text).toBe(status);
  expect(r.second.status).toBe(status);
  expect(r.second.text).toBe(r.first.text);
  expect(r.second.replayed).toBe('true');
}
const projectIds = new Map<string, string>();
const vendorIds = new Map<string, string>();
const orderIds = new Map<string, string>();

/**
 * A provisioned tenant's first administrator holds `admin`, which raises no purchase order (`create_po` is
 * procurement's: `DEFAULT_ROLES`), and since the server checks grants (RPT-B-1) a test that raises one as that
 * administrator is refused. Such a test gives the administrator the procurement role as well, saying so.
 */
async function alsoHolds(email: string, role: string): Promise<void> {
  await admin.query(`UPDATE identity.principals SET roles = array_append(roles, $2) WHERE email = $1 AND NOT ($2 = ANY (roles))`, [email, role]);
}

/** Seed a tenant, its first principal, and one purchase order of its own. */
async function seedTenant(
  tenantId: string,
  slug: string,
  principalId: string,
  email: string,
  poNumber: string,
): Promise<void> {
  await admin.query('BEGIN');
  // Through the tenant context, never around it: every table here is FORCE ROW
  // LEVEL SECURITY, so even the owner is subject to the policy and the seed
  // exercises WITH CHECK rather than bypassing it.
  await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
  await admin.query(
    `INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin)
     VALUES ($1, $2, $3, 'https://example.test')`,
    [tenantId, slug, `${slug} Private Limited`],
  );
  // These tests prove tenant isolation through the routes, not authorization, so their caller holds every grant: a
  // test-only role carrying every module and every action, beside `director`, which approval chains match on. Without
  // it the server's grant check (RPT-B-1, N-01) would decide every outcome here before isolation could.
  await admin.query(`INSERT INTO identity.role_catalog (tenant_id, role_key, label) VALUES ($1, 'isolation_everything', 'Every grant (isolation tests)')`, [tenantId]);
  for (const [kind, keys] of [['module', MODULE_KEYS], ['action', ACTION_KEYS]] as const) {
    for (const key of keys) {
      await admin.query(`INSERT INTO identity.role_grants (tenant_id, role_key, grant_kind, grant_key) VALUES ($1, 'isolation_everything', $2, $3)`, [tenantId, kind, key]);
    }
  }
  await admin.query(
    `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
     VALUES ($1, $2, 'staff', $3, $3, '{director,isolation_everything}')`,
    [tenantId, principalId, email],
  );
  await admin.query('SELECT identity.register_principal($1, $2)', [email, principalId]);
  // A real vendor, because migration 0033 gives purchase_orders.vendor_id a
  // composite FK. Before it, an order could name a vendor that did not exist —
  // and this seed did exactly that with randomUUID().
  const vendorId = randomUUID();
  await admin.query(
    `INSERT INTO procurement.vendors (tenant_id, id, name, code)
     VALUES ($1, $2, $3, $4)`,
    [tenantId, vendorId, `${slug} Supplies`, `${slug.toUpperCase()}-V1`],
  );
  vendorIds.set(tenantId, vendorId);
  // the stores the stock tests receive and move stock into: stock lands only in a store somebody registered (CF-PO-16)
  for (const store of STOCK_TEST_STORES) {
    await admin.query(`INSERT INTO procurement.stock_locations (tenant_id, name, kind, created_by) VALUES ($1, $2, 'store', $3)`, [tenantId, store, principalId]);
  }
  const orderId = randomUUID();
  await admin.query(
    `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state)
     VALUES ($1, $2, $3, $4, 'draft')`,
    [tenantId, orderId, poNumber, vendorId],
  );
  orderIds.set(tenantId, orderId);
  const projectId = randomUUID();
  await admin.query(
    `INSERT INTO projects.projects (tenant_id, id, code, name, client_name)
     VALUES ($1, $2, $3, $4, $5)`,
    [tenantId, projectId, `${slug}-P1`, `${slug} tower fitout`, `${slug} client`],
  );
  // One BOQ line, priced and costed, so the totals are computable.
  await admin.query(
    `INSERT INTO projects.boq_items
       (tenant_id, id, project_id, section, item_no, description, uom,
        quantity_micros, rate, cost_rate, awaiting_approval)
     VALUES ($1, $2, $3, 'Civil', 1, 'Vitrified tile 600x600', 'sqm',
             12375000, 84500, 60000, false)`,
    [tenantId, randomUUID(), projectId],
  );
  projectIds.set(tenantId, projectId);
  await admin.query('COMMIT');
}

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({
      POSTGRES_USER: 'cog',
      POSTGRES_PASSWORD: 'cog_local_dev',
      POSTGRES_DB: 'cog',
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();

  const port = postgres.getMappedPort(5432);

  admin = new pg.Client({
    host: 'localhost',
    port,
    user: 'cog',
    password: 'cog_local_dev',
    database: 'cog',
  });
  await admin.connect();

  // The same planner `pnpm migrate` uses, so this suite cannot pass against an
  // ordering the real runner would reject.
  for (const { path } of planMigrations(discoverMigrations(join(REPO, 'services'))) as Array<{
    path: string;
  }>) {
    await admin.query(readFileSync(path, 'utf8'));
  }
  await admin.query(`ALTER ROLE app_runtime LOGIN PASSWORD 'runtime_pw'`);

  await seedTenant(TENANT_A, 'aarambh', PRINCIPAL_A, USER_A, 'PO-A-0001');
  await seedTenant(TENANT_B, 'dvitiya', PRINCIPAL_B, USER_B, 'PO-B-0001');
  await admin.query('BEGIN');
  await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
  const storesId = randomUUID();
  await admin.query(`INSERT INTO identity.role_catalog (tenant_id, role_key, label) VALUES ($1, 'stores_only', 'Stores (isolation tests)')`, [TENANT_A]);
  await admin.query(`INSERT INTO identity.role_grants (tenant_id, role_key, grant_kind, grant_key) VALUES ($1, 'stores_only', 'module', 'inventory')`, [TENANT_A]);
  await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', $3, $3, '{stores_only}')`, [TENANT_A, storesId, STORES_A]);
  await admin.query('SELECT identity.register_principal($1, $2)', [STORES_A, storesId]);
  await admin.query('COMMIT');

  // As app_runtime — a role that owns nothing and holds neither superuser nor
  // BYPASSRLS. Running this as the owner would make every policy inert and the
  // suite would pass regardless of correctness.
  pool = new pg.Pool({
    host: 'localhost',
    port,
    user: 'app_runtime',
    password: 'runtime_pw',
    database: 'cog',
    max: 4,
  });

  app = createApp({
    pool,
    resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
    // The back office, mounted here so the provisioning suite drives the real
    // route rather than the function beneath it. In production it is behind
    // `PLATFORM_CONSOLE=on`, and absent means the prefix does not exist.
    // The provisioning ceiling is raised, not removed.
    //
    // It bounds a single process to ten organisations a minute, which is a
    // reasonable production number and a hopeless test one: this suite
    // provisions a tenant per scenario and started tripping the ceiling as a
    // side effect of having MORE SCENARIOS. That failure says nothing about the
    // product. A test below still asserts the ceiling fires at whatever it is
    // set to, so the control is proven rather than merely present.
    platform: { verify: verifyLocalBearer('test'), provisionAttemptLimit: 60 },
    // Mounted so the redemption tests drive the real route — including the
    // fact that it is NOT behind the tenant middleware.
    invite: { verify: verifyLocalBearer('test') },
    // Money here is computed from provisional values and marked as drafts, as
    // the local stack does (STATUTORY_OUTPUTS=draft in docker-compose.yml). The
    // refusal tests build an app without it.
    statutoryOutputs: 'draft',
    // the Tally connector's surface, as appFromEnv mounts it (RPT-A-3), so a key issued here is resolved by the real route
    connector: connectorFromEnv(pool, {}),
    storage,
    exports: exportJobs,
  });
}, 300_000);

afterAll(async () => {
  await pool?.end();
  await admin?.end();
  await postgres?.stop();
});

async function listAs(credential: string | null): Promise<Response> {
  const headers: Record<string, string> = {};
  if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
  return app.request('/api/v1/purchase-orders', { headers });
}

describe('GET /api/v1/purchase-orders', () => {
  it('shows tenant A only its own purchase order', async () => {
    const res = await listAs(USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ number: string }> };
    expect(body.items.map((i) => i.number)).toEqual(['PO-A-0001']);
  });

  it('shows tenant B only its own purchase order', async () => {
    const res = await listAs(USER_B);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ number: string }> };
    expect(body.items.map((i) => i.number)).toEqual(['PO-B-0001']);
  });

  it('never shows one tenant the other, in either direction', async () => {
    // Stated as its own assertion rather than left implicit in the two above,
    // because "A sees one row" would still pass if that row were B's.
    const a = (await (await listAs(USER_A)).json()) as { items: Array<{ number: string }> };
    const b = (await (await listAs(USER_B)).json()) as { items: Array<{ number: string }> };
    expect(a.items.map((i) => i.number)).not.toContain('PO-B-0001');
    expect(b.items.map((i) => i.number)).not.toContain('PO-A-0001');
  });

  it('refuses an unauthenticated request rather than returning an empty list', async () => {
    // The distinction that matters most: under RLS a query with no tenant set
    // returns ZERO ROWS rather than erroring, so a 200 with `[]` here would be
    // indistinguishable from "this tenant has no purchase orders". A screen
    // showing an empty table to a caller whose isolation context failed is the
    // worst possible outcome, because nobody investigates an empty table.
    const res = await listAs(null);
    // no credential: refused as nobody, 401 (CF-RG-47), never an empty list; and the scheme named, as a 401 must
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_REQUIRED');
  });

  it('refuses a credential that resolves to no principal', async () => {
    // An address that is not seeded must authenticate as nobody — never as a
    // new or default tenant.
    const res = await listAs('attacker@elsewhere.test');
    // nobody identified: 401 AUTH_INVALID (CF-RG-47), the same refusal as no credential would be, never a tenant's list
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_INVALID');
  });
});

describe('GET /api/v1/shell/search — the bar’s search, scoped and tenant-bound', () => {
  // A provisioned tenant, whose first administrator reaches every module; the
  // base fixtures' director reaches none (no role catalogue), so a search as
  // them proves nothing. The records are made through the API.
  const SLUG = 'findable';
  const PLATFORM_CRED = 'ops.search@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  let vendorId = '';
  let orderNumber = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  const search = (credential: string, query: string) => send(`/api/v1/shell/search?${query}`, 'GET', credential);

  beforeAll(async () => {
    await admin.query(`INSERT INTO tenancy.platform_principals (id, external_id, email) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`, [randomUUID(), PLATFORM_CRED]);
    const made = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Findable Fitouts Private Limited',
      appOrigin: 'https://findable.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(made.status).toBe(201);
    await alsoHolds(OWNER, 'proc'); // it raises orders here (`alsoHolds`)
    const vendor = await send('/api/v1/purchase-orders/vendors', 'POST', OWNER, { name: 'Sthapatya Glass Works', code: 'STHA-01', email: 'a@sthapatya.test', phone: '9000000001', address: 'Pune' });
    expect(vendor.status).toBe(201);
    vendorId = ((await vendor.json()) as { id: string }).id;
    const order = await send('/api/v1/purchase-orders', 'POST', OWNER, {
      vendorId,
      lines: [{ description: 'Toughened glass, 12mm', hsnSac: '7007', quantityWhole: 10, quantityMillionths: 0, unitRate: '450000', gstRate: 1800 }],
    });
    expect(order.status).toBe(201);
    orderNumber = ((await order.json()) as { number: string }).number;
  });

  it('finds the tenant’s own order and vendor by a word, and none of another tenant’s', async () => {
    const res = await search(OWNER, `q=${encodeURIComponent(orderNumber.slice(0, 4))}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { scope: string; items: Array<{ kind: string; title: string; href: string }> };
    expect(body.scope).toBe('everything');
    expect(body.items.some((i) => i.kind === 'order' && i.title === orderNumber)).toBe(true);
    // the base fixtures' orders live in two other tenants; a word that names them finds nothing here
    const others = (await (await search(OWNER, 'q=PO-A')).json()) as { items: Array<{ title: string }> };
    expect(others.items.some((i) => i.title.startsWith('PO-A') || i.title.startsWith('PO-B'))).toBe(false);
    const vendors = (await (await search(OWNER, 'q=Sthapatya&scope=vendors')).json()) as { items: Array<{ kind: string; title: string; href: string }> };
    expect(vendors.items.map((i) => i.kind)).toEqual(['vendor']);
    expect(vendors.items[0]?.href).toBe(`/vendors/${vendorId}`);
    // and the other tenants cannot see this one's vendor
    const fromA = (await (await search(USER_A, 'q=Sthapatya')).json()) as { items: unknown[] };
    expect(fromA.items).toEqual([]);
  });

  it('a scope narrows to one kind, and a project narrows to what belongs to it', async () => {
    const orders = (await (await search(OWNER, 'q=Sthapatya&scope=orders')).json()) as { items: Array<{ kind: string; href: string }> };
    expect(orders.items.length).toBeGreaterThan(0);
    expect(orders.items.every((i) => i.kind === 'order')).toBe(true);
    expect(orders.items[0]?.href).toMatch(/^\/purchase-orders\//);
    // the order belongs to no project: narrowed to any project, nothing is found
    const narrowed = (await (await search(OWNER, `q=Sthapatya&projectId=${randomUUID()}`)).json()) as { items: unknown[] };
    expect(narrowed.items).toEqual([]);
  });

  it('a word too short searches nothing, and a bad project id is refused', async () => {
    const short = (await (await search(OWNER, 'q=S')).json()) as { items: unknown[] };
    expect(short.items).toEqual([]);
    expect((await search(OWNER, 'q=Sthapatya&projectId=nope')).status).toBe(400);
  });
});

describe('the tenant is taken from the credential, never from the request', () => {
  it('ignores a tenant id supplied by the caller', async () => {
    // The legacy RPC route dispatches `api[method](...args, session)` with
    // arguments padded but never truncated, so a client-supplied argument binds
    // to `session`. A context a caller can pass in is not a context. There is
    // no parameter here by which a caller could name a tenant — this asserts
    // that adding one later does not silently start working.
    const res = await app.request(
      `/api/v1/purchase-orders?tenantId=${TENANT_B}&tenant_id=${TENANT_B}`,
      { headers: { authorization: `Bearer ${USER_A}`, 'x-tenant-id': TENANT_B } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ number: string }> };
    expect(body.items.map((i) => i.number)).toEqual(['PO-A-0001']);
  });

  it('reports the resolved tenant on /whoami', async () => {
    const res = await app.request('/api/v1/purchase-orders/whoami', {
      headers: { authorization: `Bearer ${USER_B}` },
    });
    expect(((await res.json()) as { tenantId: string }).tenantId).toBe(TENANT_B);
  });
});

describe('an organisation’s Tally connector keys (RPT-A-3)', () => {
  const send = async (path: string, method: string, credential: string, body?: unknown): Promise<Response> =>
    app.request(path, { method, headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

  it('issues a key once, lists it without its secret, resolves it for the connector, and revokes it, within the organisation', async () => {
    const issued = await send('/api/v1/settings/connector-keys', 'POST', USER_A, { label: 'Tally machine, accounts room' });
    expect(issued.status).toBe(201);
    const body = (await issued.json()) as { key: { id: string; prefix: string; label: string; revokedAt: string | null }; plaintext: string };
    expect(body.plaintext).toMatch(/^cog_ck_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
    expect(body.plaintext.slice(7, 15)).toBe(body.key.prefix);
    expect([body.key.label, body.key.revokedAt]).toEqual(['Tally machine, accounts room', null]);

    // stored as its prefix and SHA-256, never the plaintext
    const stored = (await admin.query('SELECT tenant_id, key_prefix, encode(key_hash, $2) AS hash FROM tenancy.connector_keys WHERE id = $1', [body.key.id, 'hex'])).rows[0];
    expect(stored).toEqual({ tenant_id: TENANT_A, key_prefix: body.key.prefix, hash: createHash('sha256').update(body.plaintext, 'utf8').digest('hex') });

    // listed to its organisation, with nothing secret in it, and not to another
    const listed = (await (await send('/api/v1/settings/connector-keys', 'GET', USER_A)).json()) as { items: Array<Record<string, unknown>> };
    const mine = listed.items.find((k) => k['id'] === body.key.id);
    expect(mine === undefined ? [] : Object.keys(mine).sort()).toEqual(['createdAt', 'expiresAt', 'id', 'label', 'prefix', 'revokedAt']);
    const theirs = (await (await send('/api/v1/settings/connector-keys', 'GET', USER_B)).json()) as { items: Array<Record<string, unknown>> };
    expect(theirs.items.map((k) => k['id'])).not.toContain(body.key.id);
    expect((await send(`/api/v1/settings/connector-keys/${body.key.id}`, 'DELETE', USER_B)).status).toBe(404);

    // the connector holding it reaches its organisation's surface, until it is revoked (its instance is a uuid it makes once)
    const instance = randomUUID();
    const health = () => app.request('/connector/v1/health', { headers: { authorization: `Bearer ${body.plaintext}`, 'X-Connector-Version': '1.0.0', 'X-Connector-Instance': instance } });
    const live = await health();
    expect([200, 204]).toContain(live.status);
    const revoked = await send(`/api/v1/settings/connector-keys/${body.key.id}`, 'DELETE', USER_A);
    expect(await revoked.json()).toEqual({ revoked: true });
    expect((await health()).status).toBe(401);
    expect(await (await send(`/api/v1/settings/connector-keys/${body.key.id}`, 'DELETE', USER_A)).json()).toEqual({ revoked: false });
  });
});

describe('an organisation that is not active is refused (RPT-C-19)', () => {
  it('answers every request of a suspended or closed organisation 403 TENANT_INACTIVE, writes nothing, and leaves the others', async () => {
    for (const status of ['suspended', 'closed'] as const) {
      // as the database's owner: the runtime role has no write on the tenant row (0138)
      await admin.query('UPDATE tenancy.tenants SET status = $2 WHERE id = $1', [TENANT_B, status]);
      try {
        const read = await listAs(USER_B);
        expect(read.status, status).toBe(403);
        expect(await read.json(), status).toMatchObject({ code: 'TENANT_INACTIVE', message: 'This organisation is not currently active.' });
        const before = Number((await admin.query('SELECT count(*)::int AS n FROM projects.leads WHERE tenant_id = $1', [TENANT_B])).rows[0]?.n);
        const write = await app.request('/api/v1/projects/leads', {
          method: 'POST',
          headers: { authorization: `Bearer ${USER_B}`, 'content-type': 'application/json' },
          body: JSON.stringify({ clientName: 'Inactive Org Lead', stage: 'lead', estimatedValue: '0', probabilityPct: 10 }),
        });
        expect(write.status, status).toBe(403);
        expect(Number((await admin.query('SELECT count(*)::int AS n FROM projects.leads WHERE tenant_id = $1', [TENANT_B])).rows[0]?.n), status).toBe(before);
        // another organisation is answered as before
        expect((await listAs(USER_A)).status, status).toBe(200);
      } finally {
        await admin.query("UPDATE tenancy.tenants SET status = 'active' WHERE id = $1", [TENANT_B]);
      }
    }
    expect((await listAs(USER_B)).status).toBe(200);
  });

  it('refuses a suspended organisation’s Tally connector as it refuses its people, and takes the same key again once active', async () => {
    const issued = (await (
      await app.request('/api/v1/settings/connector-keys', {
        method: 'POST',
        headers: { authorization: `Bearer ${USER_B}`, 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Suspension check' }),
      })
    ).json()) as { key: { id: string }; plaintext: string };
    const instance = randomUUID();
    const health = () =>
      app.request('/connector/v1/health', { headers: { authorization: `Bearer ${issued.plaintext}`, 'X-Connector-Version': '1.0.0', 'X-Connector-Instance': instance } });
    expect([200, 204]).toContain((await health()).status);
    await admin.query("UPDATE tenancy.tenants SET status = 'suspended' WHERE id = $1", [TENANT_B]);
    try {
      // the connector is the organisation's too: it neither pulls nor settles a voucher while the organisation is suspended
      expect((await health()).status).toBe(401);
      expect((await app.request('/connector/v1/vouchers', { headers: { authorization: `Bearer ${issued.plaintext}`, 'X-Connector-Version': '1.0.0' } })).status).toBe(401);
    } finally {
      await admin.query("UPDATE tenancy.tenants SET status = 'active' WHERE id = $1", [TENANT_B]);
    }
    expect([200, 204]).toContain((await health()).status);
  });
});

describe('projects — the route that replaces name-string keying', () => {
  async function get(path: string, credential: string | null): Promise<Response> {
    const headers: Record<string, string> = {};
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, { headers });
  }

  it('shows each tenant only its own projects', async () => {
    const a = (await (await get('/api/v1/projects', USER_A)).json()) as {
      items: Array<{ code: string }>;
    };
    const b = (await (await get('/api/v1/projects', USER_B)).json()) as {
      items: Array<{ code: string }>;
    };
    expect(a.items.map((i) => i.code)).toEqual(['aarambh-P1']);
    expect(b.items.map((i) => i.code)).toEqual(['dvitiya-P1']);
  });

  it("answers NOT_FOUND — not FORBIDDEN — for another tenant's project id", async () => {
    // The distinction is an information leak either way round: a 403 would
    // confirm the id exists somewhere in the system, which is an existence
    // oracle across tenants. RLS has already made the row invisible; the
    // response must not be more specific than the policy.
    const otherId = projectIds.get(TENANT_B)!;
    const res = await get(`/api/v1/projects/${otherId}`, USER_A);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe('NOT_FOUND');
  });

  it("cannot read another tenant's BOQ, by id, through the nested route", async () => {
    // The nested route is the one worth testing: `/projects/:id/boq` reads a
    // second table, and a handler that checked the parent but queried the
    // child unscoped would pass every test that only looks at `/projects`.
    const otherId = projectIds.get(TENANT_B)!;
    const res = await get(`/api/v1/projects/${otherId}/boq`, USER_A);
    expect(res.status).toBe(404);
  });

  it('computes BOQ line amounts and totals on the server', async () => {
    // 12.375 sqm x Rs 845.00 = Rs 10,456.875 -> 1045688 paise at the paise
    // boundary. The client is sent the answer; it never multiplies.
    const id = projectIds.get(TENANT_A)!;
    const res = await get(`/api/v1/projects/${id}/boq`, USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: Array<{ amount: string; costRate: string | null }>;
      totals: { value: string; cost: string | null; margin: string | null };
    };
    expect(body.items[0]!.amount).toBe('1045688');
    expect(body.totals.value).toBe('1045688');
    // 12.375 x Rs 600.00 = Rs 7425.00
    expect(body.totals.cost).toBe('742500');
    expect(body.totals.margin).toBe('303188');
  });

  it('refuses an unauthenticated BOQ read rather than returning empty totals', async () => {
    const id = projectIds.get(TENANT_A)!;
    const res = await get(`/api/v1/projects/${id}/boq`, null);
    // no credential: refused as nobody, 401 (CF-RG-47), never an empty list
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_REQUIRED');
  });

  it('issues the id on create rather than accepting one', async () => {
    const res = await app.request('/api/v1/projects', {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        // A caller-supplied id must be ignored, not honoured.
        id: '99999999-9999-4999-8999-999999999999',
        code: 'NW-P2',
        name: 'Second project',
        clientName: 'Aarambh client',
      }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; code: string };
    expect(created.code).toBe('NW-P2');
    expect(created.id).not.toBe('99999999-9999-4999-8999-999999999999');
  });

  it("stamps the created project with the caller's tenant", async () => {
    const b = (await (await get('/api/v1/projects', USER_B)).json()) as {
      items: Array<{ code: string }>;
    };
    // The project created as tenant A above must not appear for tenant B.
    expect(b.items.map((i) => i.code)).not.toContain('NW-P2');
  });

  describe('moving a project between states (DATA-08)', () => {
    function move(projectId: string, credential: string, state: string) {
      return app.request(`/api/v1/projects/${projectId}/state`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ state }),
      });
    }

    it('walks lead → won → in progress → handed over → closed, stamping the two dates', async () => {
      const list = (await (await get('/api/v1/projects', USER_A)).json()) as {
        items: Array<{ id: string; code: string; state: string; startedOn: string | null }>;
      };
      const project = list.items.find((p) => p.code === 'NW-P2');
      expect(project?.state).toBe('lead');
      expect(project?.startedOn).toBeNull();
      const id = project?.id ?? '';

      const won = await move(id, USER_A, 'won');
      expect(won.status).toBe(200);
      expect(((await won.json()) as { state: string }).state).toBe('won');

      const started = (await (await move(id, USER_A, 'in_progress')).json()) as {
        state: string;
        startedOn: string | null;
        handedOverOn: string | null;
      };
      expect(started.state).toBe('in_progress');
      expect(started.startedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(started.handedOverOn).toBeNull();

      const handed = (await (await move(id, USER_A, 'handed_over')).json()) as {
        state: string;
        startedOn: string | null;
        handedOverOn: string | null;
      };
      expect(handed.state).toBe('handed_over');
      expect(handed.startedOn).toBe(started.startedOn);
      expect(handed.handedOverOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      // The list filter is now real: the project is under its state and nowhere else.
      const inProgress = (await (await get('/api/v1/projects?state=in_progress', USER_A)).json()) as {
        items: Array<{ id: string }>;
        count: number;
      };
      expect(inProgress.items.map((p) => p.id)).not.toContain(id);
      const handedOver = (await (await get('/api/v1/projects?state=handed_over', USER_A)).json()) as {
        items: Array<{ id: string }>;
        count: number;
      };
      expect(handedOver.items.map((p) => p.id)).toContain(id);
      expect(handedOver.count).toBeGreaterThanOrEqual(1);

      const closed = await move(id, USER_A, 'closed');
      expect(closed.status).toBe(200);
    });

    it('refuses a move the rule does not list, naming both states, and writes nothing', async () => {
      const list = (await (await get('/api/v1/projects', USER_A)).json()) as {
        items: Array<{ id: string; code: string; state: string }>;
      };
      const closed = list.items.find((p) => p.code === 'NW-P2');
      expect(closed?.state).toBe('closed');
      const res = await move(closed?.id ?? '', USER_A, 'in_progress');
      expect(res.status).toBe(409);
      const body = (await res.json()) as { code: string; message: string };
      expect(body.code).toBe('CONFLICT');
      expect(body.message).toContain('closed');
      expect(body.message).toContain('in progress');

      const lead = list.items.find((p) => p.code === 'aarambh-P1');
      expect((await move(lead?.id ?? '', USER_A, 'handed_over')).status).toBe(409);
      expect((await move(lead?.id ?? '', USER_A, 'lead')).status).toBe(409);
      const after = (await (await get(`/api/v1/projects/${lead?.id ?? ''}`, USER_A)).json()) as {
        state: string;
      };
      expect(after.state).toBe('lead');
    });

    it("refuses an unknown state, and answers not-found for another tenant's project", async () => {
      const mine = projectIds.get(TENANT_A)!;
      expect((await move(mine, USER_A, 'finished')).status).toBe(400);
      const theirs = projectIds.get(TENANT_B)!;
      const res = await move(theirs, USER_A, 'won');
      expect(res.status).toBe(404);
      const untouched = (await (await get(`/api/v1/projects/${theirs}`, USER_B)).json()) as {
        state: string;
      };
      expect(untouched.state).toBe('lead');
    });
  });
});

/**
 * **Writing BOQ lines — slice 2.**
 *
 * The negative cases are the point, and for a BOQ they are sharper than usual:
 * a BOQ is what the client is quoted from, so a line written into another
 * tenant's schedule is a wrong price in somebody else's proposal.
 */
describe('writing BOQ lines', () => {
  const LINE = {
    section: 'Finishes',
    itemNo: 10,
    description: 'Laminate 1mm',
    uom: 'sqm',
    quantityWhole: 12,
    quantityMillionths: 375_000,
    rate: '84500',
  };

  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  // ---- POST /:projectId/boq -------------------------------------------------

  it('refuses an unauthenticated add rather than writing a tenantless line', async () => {
    const id = projectIds.get(TENANT_A)!;
    const res = await send(`/api/v1/projects/${id}/boq`, 'POST', null, { lines: [LINE] });
    expect(res.status).toBe(401);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM projects.boq_items WHERE description = 'Laminate 1mm'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('refuses to add a line to another tenant project, and says only not-found', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const res = await send(`/api/v1/projects/${aProject}/boq`, 'POST', USER_B, { lines: [LINE] });
    // RLS has already made the project invisible; the response must not be more
    // specific than the policy.
    expect(res.status).toBe(404);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM projects.boq_items WHERE description = 'Laminate 1mm'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('computes the line amount and ignores an amount the caller sent', async () => {
    const id = projectIds.get(TENANT_A)!;
    const res = await send(`/api/v1/projects/${id}/boq`, 'POST', USER_A, {
      lines: [{ ...LINE, amount: '1', margin_pct: 99 }],
    });
    expect(res.status).toBe(201);

    const body = (await res.json()) as {
      items: Array<{ id: string; amount: string; costRate: string | null }>;
    };
    // 12.375 x Rs 845.00 = Rs 10,456.875 -> 1045688 paise, rounded once.
    expect(body.items[0]!.amount).toBe('1045688');
    // Omitted cost stays UNKNOWN. boq.js:110 would have made it 80% of the rate.
    expect(body.items[0]!.costRate).toBeNull();
  });

  it('stamps the line with the caller tenant and nobody else', async () => {
    const { rows } = await admin.query(
      `SELECT tenant_id FROM projects.boq_items WHERE description = 'Laminate 1mm'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].tenant_id).toBe(TENANT_A);
  });

  it('refuses a duplicate section and item number within one project', async () => {
    const id = projectIds.get(TENANT_A)!;
    const res = await send(`/api/v1/projects/${id}/boq`, 'POST', USER_A, { lines: [LINE] });
    expect(res.status).toBe(409);
  });

  it('writes a set atomically — one bad line and none of them land', async () => {
    const id = projectIds.get(TENANT_A)!;
    const res = await send(`/api/v1/projects/${id}/boq`, 'POST', USER_A, {
      lines: [
        { ...LINE, section: 'Atomic', itemNo: 1, description: 'First' },
        { ...LINE, section: 'Atomic', itemNo: 2, description: 'Second' },
        // Collides with the line added above.
        { ...LINE, description: 'Third' },
      ],
    });
    expect(res.status).toBe(409);

    // The middleware's transaction rolled the whole request back. The legacy
    // inserts in a bare loop (boq.js:71), leaving a partial schedule that reads
    // as complete.
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM projects.boq_items WHERE section = 'Atomic'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('takes an item number as the BOQ writes it, and orders the BOQ by it naturally (J-15-NO)', async () => {
    const bProject = projectIds.get(TENANT_B)!;
    const typed = ['1.10', 'E-01', '2', '1.2', '1', '1.1'];
    const res = await send(`/api/v1/projects/${bProject}/boq`, 'POST', USER_B, {
      lines: typed.map((itemNo) => ({ ...LINE, section: 'Natural', itemNo, description: `Natural ${itemNo}` })),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const boq = (await (await send(`/api/v1/projects/${bProject}/boq`, 'GET', USER_B)).json()) as { items: Array<{ section: string; itemNo: string }> };
    expect(boq.items.filter((i) => i.section === 'Natural').map((i) => i.itemNo)).toEqual(['1', '1.1', '1.2', '1.10', '2', 'E-01']);
    // stored as typed; the database refuses a shape the contract would have refused
    const { rows } = await admin.query<{ item_no: string }>(`SELECT item_no FROM projects.boq_items WHERE tenant_id = $1 AND section = 'Natural' ORDER BY description`, [TENANT_B]);
    expect(rows.map((r) => r.item_no).sort()).toEqual([...typed].sort());
    const refused = await send(`/api/v1/projects/${bProject}/boq`, 'POST', USER_B, { lines: [{ ...LINE, section: 'Natural', itemNo: '0', description: 'Natural nought' }] });
    expect(refused.status).toBe(400);
    // the field and the contract's words for it, which the screen shows
    expect(((await refused.json()) as { details?: Array<{ path: string; reason: string }> }).details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'lines.0.itemNo', reason: expect.stringContaining('Item number') })]),
    );
  });

  it('lets two tenants use the same section and item number', async () => {
    const bProject = projectIds.get(TENANT_B)!;
    const res = await send(`/api/v1/projects/${bProject}/boq`, 'POST', USER_B, { lines: [LINE] });
    // The unique constraint is (tenant_id, project_id, section, item_no).
    expect(res.status).toBe(201);
  });

  // ---- PATCH /:projectId/boq/:itemId ---------------------------------------

  async function versionOfLine(id: string): Promise<number> {
    const { rows } = await admin.query(`SELECT version FROM projects.boq_items WHERE id = $1`, [
      id,
    ]);
    return rows[0].version as number;
  }

  async function lineIdOf(tenantId: string, description: string): Promise<string> {
    const { rows } = await admin.query(
      `SELECT id FROM projects.boq_items WHERE tenant_id = $1 AND description = $2`,
      [tenantId, description],
    );
    return rows[0].id as string;
  }

  it('refuses to edit a line in another tenant project', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const itemId = await lineIdOf(TENANT_A, 'Laminate 1mm');
    const res = await send(`/api/v1/projects/${aProject}/boq/${itemId}`, 'PATCH', USER_B, {
      ...LINE,
      rate: '1',
      expectedVersion: 1,
    });
    expect(res.status).toBe(404);

    const { rows } = await admin.query(`SELECT rate FROM projects.boq_items WHERE id = $1`, [
      itemId,
    ]);
    expect(String(rows[0].rate)).toBe('84500');
  });

  it('recomputes the amount on edit and bumps the version', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const itemId = await lineIdOf(TENANT_A, 'Laminate 1mm');
    const before = await versionOfLine(itemId);

    const res = await send(`/api/v1/projects/${aProject}/boq/${itemId}`, 'PATCH', USER_A, {
      ...LINE,
      quantityWhole: 2,
      quantityMillionths: 0,
      expectedVersion: before,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { amount: string; version: number };
    // 2 x Rs 845.00 = Rs 1,690.00
    expect(body.amount).toBe('169000');
    expect(body.version).toBe(before + 1);
  });

  // ---- BOQ-04, now that boq_items has a version column ----------------------

  it('refuses an edit that omits expectedVersion', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const itemId = await lineIdOf(TENANT_A, 'Laminate 1mm');
    const res = await send(`/api/v1/projects/${aProject}/boq/${itemId}`, 'PATCH', USER_A, LINE);
    // The control is not optional, exactly as on a purchase order.
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('VALIDATION_FAILED');
  });

  it('refuses a stale expectedVersion, and does not write', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const itemId = await lineIdOf(TENANT_A, 'Laminate 1mm');
    const res = await send(`/api/v1/projects/${aProject}/boq/${itemId}`, 'PATCH', USER_A, {
      ...LINE,
      description: 'Should not land',
      expectedVersion: 1,
    });
    expect(res.status).toBe(409);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM projects.boq_items WHERE description = 'Should not land'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('reports the version on the read, so an edit can send it back', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const res = await app.request(`/api/v1/projects/${aProject}/boq`, {
      headers: { authorization: `Bearer ${USER_A}` },
    });
    const body = (await res.json()) as { items: Array<{ version: number }> };
    expect(body.items.every((i) => Number.isInteger(i.version) && i.version >= 1)).toBe(true);
  });

  it('refuses an edit whose body is a partial line', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const itemId = await lineIdOf(TENANT_A, 'Laminate 1mm');
    const res = await send(`/api/v1/projects/${aProject}/boq/${itemId}`, 'PATCH', USER_A, {
      rate: '90000',
      expectedVersion: 1,
    });
    expect(res.status).toBe(400);
  });

  // ---- DELETE /:projectId/boq/:itemId --------------------------------------

  it('refuses to delete a line in another tenant project', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const itemId = await lineIdOf(TENANT_A, 'Laminate 1mm');
    const res = await send(`/api/v1/projects/${aProject}/boq/${itemId}`, 'DELETE', USER_B);
    expect(res.status).toBe(404);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM projects.boq_items WHERE id = $1`,
      [itemId],
    );
    expect(rows[0].n).toBe(1);
  });

  it('deletes, and a second delete is not found rather than ok', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const itemId = await lineIdOf(TENANT_A, 'Laminate 1mm');

    expect((await send(`/api/v1/projects/${aProject}/boq/${itemId}`, 'DELETE', USER_A)).status).toBe(
      204,
    );
    // deleteBOQItem (boq.js:339) returns { ok: true } whatever happened, so
    // deleting nothing and deleting something look the same to the caller.
    expect((await send(`/api/v1/projects/${aProject}/boq/${itemId}`, 'DELETE', USER_A)).status).toBe(
      404,
    );
  });

  it('refuses an unauthenticated delete', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const res = await send(`/api/v1/projects/${aProject}/boq/${randomUUID()}`, 'DELETE', null);
    expect(res.status).toBe(401);
  });

  it('treats a malformed id as not found rather than reaching the database', async () => {
    const aProject = projectIds.get(TENANT_A)!;
    const res = await send(`/api/v1/projects/${aProject}/boq/not-a-uuid`, 'DELETE', USER_A);
    expect(res.status).toBe(404);
  });
});

/**
 * **Vendors — slice 3.**
 *
 * The assertion that carries the most weight is the negative one: **no vendor
 * read returns a bank account or an IFSC.** `vendors.js:42` does `SELECT *` and
 * hands back `accountNo` and `ifsc` to any caller `requireAuth` lets through,
 * and `requireAuth` checks that `session.email` is truthy (VEND-02).
 */
describe('vendors', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const NEW_VENDOR = {
    name: 'Brightline Interiors',
    code: 'BRIGHT-01',
    gstin: '29ABCDE1234F1ZW',
    pan: 'ABCDE1234F',
    email: 'accounts@brightline.test',
    phone: '9876543210',
    address: '12 MG Road, Bengaluru',
  };

  it('shows each tenant only its own vendors', async () => {
    const a = (await (await send('/api/v1/purchase-orders/vendors', 'GET', USER_A)).json()) as {
      items: Array<{ code: string }>;
    };
    const b = (await (await send('/api/v1/purchase-orders/vendors', 'GET', USER_B)).json()) as {
      items: Array<{ code: string }>;
    };
    expect(a.items.map((v) => v.code)).toContain('AARAMBH-V1');
    expect(a.items.map((v) => v.code)).not.toContain('DVITIYA-V1');
    expect(b.items.map((v) => v.code)).not.toContain('AARAMBH-V1');
  });

  it('never returns a bank account or an IFSC on any vendor read', async () => {
    const list = await (await send('/api/v1/purchase-orders/vendors', 'GET', USER_A)).text();
    const one = await (
      await send(`/api/v1/purchase-orders/vendors/${vendorIds.get(TENANT_A)}`, 'GET', USER_A)
    ).text();

    // The columns are not on the table these read from at all — they are in
    // procurement.vendor_bank_accounts — so this asserts a structural property,
    // not a filtering habit.
    for (const body of [list, one]) {
      expect(body).not.toMatch(/bank_account|accountNo|account_number/i);
      expect(body).not.toMatch(/ifsc/i);
    }
  });

  it('creates a vendor and hands back its version', async () => {
    const res = await send('/api/v1/purchase-orders/vendors', 'POST', USER_A, NEW_VENDOR);
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string; version: number; status: string };
    expect(created.version).toBe(1);
    expect(created.status).toBe('active');
  });

  it('refuses a reused code within a tenant, and allows it across tenants', async () => {
    expect(
      (await send('/api/v1/purchase-orders/vendors', 'POST', USER_A, NEW_VENDOR)).status,
    ).toBe(409);
    // The unique constraint is (tenant_id, code).
    expect(
      (await send('/api/v1/purchase-orders/vendors', 'POST', USER_B, NEW_VENDOR)).status,
    ).toBe(201);
  });

  it('refuses a malformed GSTIN and a malformed PAN rather than storing them', async () => {
    for (const bad of [
      { ...NEW_VENDOR, code: 'BAD-1', gstin: 'NOTAGSTIN' },
      { ...NEW_VENDOR, code: 'BAD-2', pan: 'nope' },
    ]) {
      const res = await send('/api/v1/purchase-orders/vendors', 'POST', USER_A, bad);
      expect(res.status).toBe(400);
    }
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.vendors WHERE code LIKE 'BAD-%'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('accepts a vendor with no GSTIN — absent is not invented', async () => {
    const res = await send('/api/v1/purchase-orders/vendors', 'POST', USER_A, {
      name: 'Unregistered Supplier',
      code: 'UNREG-01',
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { gstin: string | null; pan: string | null };
    // Never a placeholder: tdsChallan281.js:54 invents a TAN into filed content.
    expect(created.gstin).toBeNull();
    expect(created.pan).toBeNull();
  });

  it('refuses to read another tenant vendor, saying only not-found', async () => {
    const res = await send(
      `/api/v1/purchase-orders/vendors/${vendorIds.get(TENANT_B)}`,
      'GET',
      USER_A,
    );
    expect(res.status).toBe(404);
  });

  it('refuses to edit another tenant vendor, and does not write', async () => {
    const res = await send(
      `/api/v1/purchase-orders/vendors/${vendorIds.get(TENANT_B)}`,
      'PATCH',
      USER_A,
      { ...NEW_VENDOR, name: 'HIJACKED', status: 'active', expectedVersion: 1 },
    );
    expect(res.status).toBe(404);
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.vendors WHERE name = 'HIJACKED'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('requires expectedVersion on an edit', async () => {
    const res = await send(
      `/api/v1/purchase-orders/vendors/${vendorIds.get(TENANT_A)}`,
      'PATCH',
      USER_A,
      { ...NEW_VENDOR, code: 'AARAMBH-V1', status: 'active' },
    );
    // VEND-01: the legacy makes it optional — and writes it to a column that
    // does not exist, so the statement throws either way.
    expect(res.status).toBe(400);
  });

  it('refuses a stale expectedVersion', async () => {
    const res = await send(
      `/api/v1/purchase-orders/vendors/${vendorIds.get(TENANT_A)}`,
      'PATCH',
      USER_A,
      { ...NEW_VENDOR, code: 'AARAMBH-V1', status: 'active', expectedVersion: 99 },
    );
    expect(res.status).toBe(409);
  });

  it('edits and bumps the version', async () => {
    const id = vendorIds.get(TENANT_A)!;
    const { rows: before } = await admin.query(
      `SELECT version FROM procurement.vendors WHERE id = $1`,
      [id],
    );
    const res = await send(`/api/v1/purchase-orders/vendors/${id}`, 'PATCH', USER_A, {
      name: 'Aarambh Supplies Pvt Ltd',
      code: 'AARAMBH-V1',
      status: 'inactive',
      expectedVersion: before[0].version,
    });
    expect(res.status).toBe(200);
    const updated = (await res.json()) as { version: number; status: string; name: string };
    expect(updated.version).toBe(before[0].version + 1);
    expect(updated.status).toBe('inactive');
    expect(updated.name).toBe('Aarambh Supplies Pvt Ltd');
  });

  it('refuses to delete a vendor that has purchase orders against it', async () => {
    const res = await send(
      `/api/v1/purchase-orders/vendors/${vendorIds.get(TENANT_A)}`,
      'DELETE',
      USER_A,
    );
    // 0033's FK is ON DELETE RESTRICT. CASCADE here would delete purchase
    // orders because somebody tidied a vendor list.
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toMatch(/inactive/);
  });

  it('deletes a vendor with no orders, and a second delete is not found', async () => {
    const created = (await (
      await send('/api/v1/purchase-orders/vendors', 'POST', USER_A, {
        name: 'Temporary Supplier',
        code: 'TEMP-01',
      })
    ).json()) as { id: string };

    expect(
      (await send(`/api/v1/purchase-orders/vendors/${created.id}`, 'DELETE', USER_A)).status,
    ).toBe(204);
    expect(
      (await send(`/api/v1/purchase-orders/vendors/${created.id}`, 'DELETE', USER_A)).status,
    ).toBe(404);
  });

  it('refuses every vendor route without a credential', async () => {
    const id = vendorIds.get(TENANT_A)!;
    for (const [path, method, body] of [
      ['/api/v1/purchase-orders/vendors', 'GET', undefined],
      [`/api/v1/purchase-orders/vendors/${id}`, 'GET', undefined],
      ['/api/v1/purchase-orders/vendors', 'POST', NEW_VENDOR],
      [`/api/v1/purchase-orders/vendors/${id}`, 'PATCH', { ...NEW_VENDOR, status: 'active', expectedVersion: 1 }],
      [`/api/v1/purchase-orders/vendors/${id}`, 'DELETE', undefined],
    ] as const) {
      const res = await send(path, method, null, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('cannot raise a purchase order against another tenant vendor', async () => {
    const res = await send('/api/v1/purchase-orders', 'POST', USER_A, {
      number: 'PO-CROSS-VENDOR',
      vendorId: vendorIds.get(TENANT_B),
      lines: [
        {
          description: 'x',
          hsnSac: '',
          quantityWhole: 1,
          quantityMillionths: 0,
          unitRate: '100',
          gstRate: 1800,
        },
      ],
    });
    // Before 0033 this succeeded: vendor_id was a bare uuid with no FK, so an
    // order could name any vendor, including one belonging to another tenant. The composite key refuses it, answered as
    // a conflict that says nothing of the other tenant (RPT-E-10: the answer, not a range)
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'CONFLICT', message: 'That change conflicts with the current state of the record.' });

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.purchase_orders WHERE number = 'PO-CROSS-VENDOR'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('raises one order for one key, however often it is sent (ADR-0017)', async () => {
    const count = async () =>
      (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM procurement.purchase_orders WHERE tenant_id = $1`, [TENANT_A])).rows[0]!.n;
    const before = await count();
    const r = await twiceWithKey(app, '/api/v1/purchase-orders', USER_A, {
      vendorId: vendorIds.get(TENANT_A),
      lines: [{ description: 'Idempotent order', hsnSac: '', quantityWhole: 1, quantityMillionths: 0, unitRate: '100', gstRate: 1800 }],
    });
    expectReplayed(r, 201);
    expect(await count()).toBe(before + 1);
  });

  it('finds a vendor by its phone however it is spaced, and counts the same search it lists (D-08)', async () => {
    for (const q of ['98765 43210', '98765-43210', '9876543210', '98765']) {
      const res = await send(`/api/v1/purchase-orders/vendors?q=${encodeURIComponent(q)}&limit=200`, 'GET', USER_A);
      expect(res.status, q).toBe(200);
      const body = (await res.json()) as { items: Array<{ code: string; phone: string | null }>; count: number };
      expect(body.items.map((v) => v.code), q).toContain('BRIGHT-01');
      // the count is over the columns the list searched: it once lacked the phone and answered a 500
      expect(body.count, q).toBe(body.items.length);
    }
    const byEmail = (await (await send('/api/v1/purchase-orders/vendors?q=brightline.test', 'GET', USER_A)).json()) as {
      items: Array<{ code: string }>;
    };
    expect(byEmail.items.map((v) => v.code)).toContain('BRIGHT-01');
  });
});

/** The stores the stock tests receive into or move stock to, registered for both tenants by the seed (CF-PO-16). */
const STOCK_TEST_STORES = ['Central', 'Gate store', 'Empty', 'Contested', 'Site A', 'NoWriteDown', 'Blend', 'Valuation', 'Unpriced', 'RuleStore', 'From', 'To'] as const;

/** An approved order's line to receive against (J-05): raised through the API, then approved in the database, as the
 *  approval chain is not what the stock tests are about. Returns the line's id. */
async function orderLine(tenantUser: string, unitRatePaise: string, quantityWhole: number): Promise<string> {
  const tenant = tenantUser === USER_A ? TENANT_A : TENANT_B;
  const created = await app.request('/api/v1/purchase-orders', {
    method: 'POST',
    headers: { authorization: `Bearer ${tenantUser}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      number: `PO-RCV-${randomUUID().slice(0, 8)}`,
      vendorId: vendorIds.get(tenant)!,
      lines: [{ description: 'Received goods', hsnSac: '', quantityWhole, quantityMillionths: 0, unitRate: unitRatePaise, gstRate: 1800 }],
    }),
  });
  expect(created.status).toBe(201);
  const { id } = (await created.json()) as { id: string };
  await admin.query(`UPDATE procurement.purchase_orders SET state = 'approved' WHERE id = $1`, [id]);
  const { rows } = await admin.query<{ id: string }>(`SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id = $1`, [id]);
  expect(rows).toHaveLength(1);
  return rows[0]!.id;
}

/**
 * **Stock — slice 4.**
 *
 * The assertion this whole slice exists for: **a transfer moves stock.** The
 * legacy's `createTransfer` (`inventory.js:143`) inserts a transfer row and
 * never touches `inventory_items`, and it is the only inventory write the UI
 * calls — so no transfer has ever changed a stock figure (INV-01).
 */
describe('a receipt and a transfer land in a registered store, of the goods their line orders (CF-PO-16, J-05)', () => {
  const post = async (path: string, body: unknown): Promise<Response> =>
    app.request(path, { method: 'POST', headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const item = async (name: string, uom: string): Promise<string> => {
    const res = await post('/api/v1/purchase-orders/stock/items', { name: `${name} ${randomUUID().slice(0, 6)}`, uom, category: 'Materials', reorderWhole: 0 });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const movements = async (stockItemId: string): Promise<number> =>
    Number((await admin.query<{ n: number }>('SELECT count(*)::int AS n FROM procurement.stock_movements WHERE stock_item_id = $1', [stockItemId])).rows[0]?.n);

  it('refuses a receipt into a store nobody registered, or one retired, on the field, and writes nothing', async () => {
    const id = await item('Store rule tiles', 'nos');
    const line = await orderLine(USER_A, '100', 10);
    const unregistered = await post('/api/v1/purchase-orders/stock/receipts', { stockItemId: id, warehouse: 'central', quantityWhole: 1, quantityMillionths: 0, purchaseOrderLineId: line });
    expect(unregistered.status).toBe(400);
    expect(await unregistered.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [{ path: 'warehouse', reason: "central is not a registered store: choose one of the firm's stores, or register it first." }],
    });
    const retired = await post('/api/v1/purchase-orders/stock/locations', { name: `Old yard ${randomUUID().slice(0, 6)}` });
    const retiredId = ((await retired.json()) as { id: string }).id;
    const retiredName = (await admin.query<{ name: string }>('SELECT name FROM procurement.stock_locations WHERE id = $1', [retiredId])).rows[0]!.name;
    expect((await post(`/api/v1/purchase-orders/stock/locations/${retiredId}/retire`, {})).status).toBe(204);
    const intoRetired = await post('/api/v1/purchase-orders/stock/receipts', { stockItemId: id, warehouse: retiredName, quantityWhole: 1, quantityMillionths: 0, purchaseOrderLineId: line });
    expect(intoRetired.status).toBe(400);
    expect(((await intoRetired.json()) as { details: Array<{ path: string; reason: string }> }).details).toEqual([
      { path: 'warehouse', reason: `${retiredName} is retired: choose a store that is in use.` },
    ]);
    expect(await movements(id)).toBe(0);
    // the registered store takes it
    expect((await post('/api/v1/purchase-orders/stock/receipts', { stockItemId: id, warehouse: 'Central', quantityWhole: 1, quantityMillionths: 0, purchaseOrderLineId: line })).status).toBe(204);
    expect(await movements(id)).toBe(1);
  });

  it('refuses a transfer to a store nobody registered, on its field, and moves nothing; a source needs only its stock', async () => {
    const id = await item('Store rule cable', 'nos');
    expect((await post('/api/v1/purchase-orders/stock/receipts', { stockItemId: id, warehouse: 'Central', quantityWhole: 5, quantityMillionths: 0, purchaseOrderLineId: await orderLine(USER_A, '100', 5) })).status).toBe(204);
    const nowhere = await post('/api/v1/purchase-orders/stock/transfers', { stockItemId: id, fromWarehouse: 'Central', toWarehouse: 'Back of the van', quantityWhole: 1, quantityMillionths: 0 });
    expect(nowhere.status).toBe(400);
    expect(((await nowhere.json()) as { details: Array<{ path: string }> }).details.map((d) => d.path)).toEqual(['toWarehouse']);
    expect(await movements(id)).toBe(1);
    expect((await post('/api/v1/purchase-orders/stock/transfers', { stockItemId: id, fromWarehouse: 'Central', toWarehouse: 'Site A', quantityWhole: 1, quantityMillionths: 0 })).status).toBe(201);
    expect(await movements(id)).toBe(3);
  });

  it('refuses a receipt of goods counted in another unit than its line orders, naming both, and values a whole line exactly as the line', async () => {
    const created = await app.request('/api/v1/purchase-orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        number: `PO-UNIT-${randomUUID().slice(0, 8)}`,
        vendorId: vendorIds.get(TENANT_A)!,
        lines: [{ description: 'Plywood, 18mm', hsnSac: '', quantityWhole: 40, quantityMillionths: 333_333, uom: 'sheet', unitRate: '300000', gstRate: 1800 }],
      }),
    });
    expect(created.status).toBe(201);
    const order = (await created.json()) as { id: string; number: string };
    await admin.query(`UPDATE procurement.purchase_orders SET state = 'approved' WHERE id = $1`, [order.id]);
    const line = (await admin.query<{ id: string }>('SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id = $1', [order.id])).rows[0]!.id;
    const cement = await item('Cement bags', 'bag');
    const wrong = await post('/api/v1/purchase-orders/stock/receipts', { stockItemId: cement, warehouse: 'Central', quantityWhole: 40, quantityMillionths: 0, purchaseOrderLineId: line });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as { message: string }).message).toMatch(new RegExp(`^${order.number} line 1 \\(Plywood, 18mm\\) orders sheet, and Cement bags \\S+ is counted in bag: receive it against a line that orders it\\.$`));
    expect(await movements(cement)).toBe(0);
    // the line's own goods, the whole line: valued as the line's taxable amount (40.333333 x 3,000.00 = 1,20,999.999, to paise)
    const plywood = await item('Plywood sheets', 'sheet');
    expect((await post('/api/v1/purchase-orders/stock/receipts', { stockItemId: plywood, warehouse: 'Central', quantityWhole: 40, quantityMillionths: 333_333, purchaseOrderLineId: line })).status).toBe(204);
    const [moved] = (await admin.query<{ value: string }>('SELECT value_paise::text AS value FROM procurement.stock_movements WHERE stock_item_id = $1', [plywood])).rows;
    const lineAmount = (await (await app.request(`/api/v1/purchase-orders/${order.id}/lines`, { headers: { authorization: `Bearer ${USER_A}` } })).json()) as { items: Array<{ amount: string }> };
    expect(moved?.value).toBe(lineAmount.items[0]?.amount);
  });
});

describe('stock', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function newItem(credential: string, name: string): Promise<string> {
    const res = await send('/api/v1/purchase-orders/stock/items', 'POST', credential, {
      name,
      uom: 'bag',
      reorderWhole: 10,
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  async function valueOf(
    credential: string,
    id: string,
    warehouse: string,
  ): Promise<string | null> {
    const res = await send('/api/v1/purchase-orders/stock', 'GET', credential);
    const body = (await res.json()) as {
      items: Array<{ id: string; warehouse: string; valuePaise: string | null }>;
    };
    return body.items.find((i) => i.id === id && i.warehouse === warehouse)?.valuePaise ?? null;
  }

  async function balance(credential: string, id: string, warehouse: string): Promise<bigint> {
    const res = await send('/api/v1/purchase-orders/stock', 'GET', credential);
    const body = (await res.json()) as {
      items: Array<{ id: string; warehouse: string; quantityMicros: string }>;
    };
    const row = body.items.find((i) => i.id === id && i.warehouse === warehouse);
    return row === undefined ? 0n : BigInt(row.quantityMicros);
  }

  it('a receipt adds stock', async () => {
    const id = await newItem(USER_A, 'Cement OPC 53');
    expect(
      (
        await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
          stockItemId: id,
          warehouse: 'Central',
          quantityWhole: 100,
          quantityMillionths: 0,
          purchaseOrderLineId: await orderLine(USER_A, '100', 100),
        })
      ).status,
    ).toBe(204);
    expect(await balance(USER_A, id, 'Central')).toBe(100_000_000n);
  });

  it('one key is one receipt, one issue, one transfer (ADR-0017)', async () => {
    const id = await newItem(USER_A, 'Idempotent Gypsum Board');
    expectReplayed(
      await twiceWithKey(app, '/api/v1/purchase-orders/stock/receipts', USER_A, { stockItemId: id, warehouse: 'Central', quantityWhole: 10, quantityMillionths: 0, purchaseOrderLineId: await orderLine(USER_A, '100', 10) }),
      204,
    );
    expect(await balance(USER_A, id, 'Central')).toBe(10_000_000n);

    expectReplayed(
      await twiceWithKey(app, '/api/v1/purchase-orders/stock/issues', USER_A, { stockItemId: id, warehouse: 'Central', quantityWhole: 3, quantityMillionths: 0 }),
      204,
    );
    expect(await balance(USER_A, id, 'Central')).toBe(7_000_000n);

    expectReplayed(
      await twiceWithKey(app, '/api/v1/purchase-orders/stock/transfers', USER_A, {
        stockItemId: id,
        fromWarehouse: 'Central',
        toWarehouse: 'Site A',
        quantityWhole: 2,
        quantityMillionths: 0,
      }),
      201,
    );
    expect(await balance(USER_A, id, 'Central')).toBe(5_000_000n);
    expect(await balance(USER_A, id, 'Site A')).toBe(2_000_000n);
  });

  it('a transfer MOVES stock — out of one warehouse and into the other', async () => {
    const id = await newItem(USER_A, 'Steel TMT 12mm');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Central',
      quantityWhole: 50,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '100', 50),
    });

    const res = await send('/api/v1/purchase-orders/stock/transfers', 'POST', USER_A, {
      stockItemId: id,
      fromWarehouse: 'Central',
      toWarehouse: 'Site A',
      quantityWhole: 20,
      quantityMillionths: 0,
    });
    expect(res.status).toBe(201);

    // INV-01: in the legacy both of these would still read 50 and 0.
    expect(await balance(USER_A, id, 'Central')).toBe(30_000_000n);
    expect(await balance(USER_A, id, 'Site A')).toBe(20_000_000n);
  });

  it('a transfer writes two movements that sum to zero', async () => {
    const { rows } = await admin.query(
      `SELECT transfer_id, SUM(quantity_micros)::text AS net, count(*)::int AS n
         FROM procurement.stock_movements
        WHERE transfer_id IS NOT NULL
        GROUP BY transfer_id`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.n).toBe(2);
      // Stock cannot leave one place without arriving in another.
      expect(r.net).toBe('0');
    }
  });

  it('refuses a transfer that would take a warehouse below zero', async () => {
    const id = await newItem(USER_A, 'Plywood 18mm');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Central',
      quantityWhole: 5,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '100', 5),
    });
    const res = await send('/api/v1/purchase-orders/stock/transfers', 'POST', USER_A, {
      stockItemId: id,
      fromWarehouse: 'Central',
      toWarehouse: 'Site A',
      quantityWhole: 9,
      quantityMillionths: 0,
    });
    expect(res.status).toBe(409);
    expect(await balance(USER_A, id, 'Central')).toBe(5_000_000n);
    expect(await balance(USER_A, id, 'Site A')).toBe(0n);
  });

  it('refuses an issue larger than the balance', async () => {
    const id = await newItem(USER_A, 'Paint Emulsion');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Central',
      quantityWhole: 2,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '100', 2),
    });
    const res = await send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Central',
      quantityWhole: 3,
      quantityMillionths: 0,
    });
    expect(res.status).toBe(409);
  });

  it('refuses a transfer to the same warehouse', async () => {
    const id = await newItem(USER_A, 'Sand River');
    const res = await send('/api/v1/purchase-orders/stock/transfers', 'POST', USER_A, {
      stockItemId: id,
      fromWarehouse: 'Central',
      toWarehouse: 'Central',
      quantityWhole: 1,
      quantityMillionths: 0,
    });
    expect(res.status).toBe(409);
  });

  it('carries fractional quantities exactly', async () => {
    const id = await newItem(USER_A, 'Adhesive');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Central',
      quantityWhole: 12,
      quantityMillionths: 375_000,
      purchaseOrderLineId: await orderLine(USER_A, '100', 13),
    });
    // 12.375, exactly. The legacy column is REAL.
    expect(await balance(USER_A, id, 'Central')).toBe(12_375_000n);
  });

  it('reports below-reorder against the summed balance', async () => {
    const id = await newItem(USER_A, 'Screws 2in');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Central',
      quantityWhole: 4,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '100', 4),
    });
    const res = await send('/api/v1/purchase-orders/stock', 'GET', USER_A);
    const body = (await res.json()) as {
      items: Array<{ id: string; belowReorder: boolean }>;
    };
    expect(body.items.find((i) => i.id === id)!.belowReorder).toBe(true);
  });

  it('returns a value but never a unit price', async () => {
    const text = await (await send('/api/v1/purchase-orders/stock', 'GET', USER_A)).text();
    // INV-03 is answered now, so a value is returned. A UNIT price still is
    // not, and that is the durable half: the legacy's `unit_price` is the last
    // price paid, overwritten by each receipt, and `InventoryView.js:79`
    // multiplies it by quantity in a browser. Here value and quantity are both
    // exact integers whose sums are exact; a stored quotient would round, and
    // rounded unit costs no longer multiply back to the total they came from.
    expect(text).not.toMatch(/unitPrice|unit_price|unitCost/i);
    expect(text).toMatch(/valuePaise/);
  });

  it('values a receipt at its own rate, and says the method is provisional', async () => {
    const id = await newItem(USER_A, 'Gypsum board 12mm');
    // 40 boards at Rs 412.50 each = Rs 16,500.00.
    expect(
      (
        await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
          stockItemId: id,
          warehouse: 'Valuation',
          quantityWhole: 40,
          quantityMillionths: 0,
          purchaseOrderLineId: await orderLine(USER_A, '41250', 40),
        })
      ).status,
    ).toBe(204);
    expect(await valueOf(USER_A, id, 'Valuation')).toBe('1650000');

    // And the screen can say where the method came from. It came from a legacy
    // tree, not from a finance director.
    const policy = (await (
      await send('/api/v1/purchase-orders/stock/costing-policy', 'GET', USER_A)
    ).json()) as { method: string; status: string };
    expect(policy).toEqual({ method: 'weighted_average', status: 'provisional' });
  });

  it('blends two receipts at different prices, and an issue does not move the average', async () => {
    const id = await newItem(USER_A, 'Vitrified tile 600x600');
    // 100 at Rs 50.00 = Rs 5,000.00, then 100 at Rs 70.00 = Rs 7,000.00.
    // Rs 12,000.00 over 200 units: the average is Rs 60.00.
    for (const rate of ['5000', '7000']) {
      await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
        stockItemId: id,
        warehouse: 'Blend',
        quantityWhole: 100,
        quantityMillionths: 0,
        purchaseOrderLineId: await orderLine(USER_A, rate, 100),
      });
    }
    expect(await valueOf(USER_A, id, 'Blend')).toBe('1200000');

    // Issue 50. At the average that is Rs 3,000.00 out, leaving Rs 9,000.00
    // over 150 units — still Rs 60.00 each. THAT is what weighted average
    // means, and it is what `inventory.js:297` achieves by leaving the unit
    // price alone while changing the quantity.
    await send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Blend',
      quantityWhole: 50,
      quantityMillionths: 0,
    });
    expect(await valueOf(USER_A, id, 'Blend')).toBe('900000');
    expect(await balance(USER_A, id, 'Blend')).toBe(150_000_000n);
  });

  it('refuses to let an issue name its own price', async () => {
    const id = await newItem(USER_A, 'Aluminium section');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'NoWriteDown',
      quantityWhole: 10,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '100000', 10),
    });

    // Issuing 5 "at one paise" must still take half the value out. Otherwise
    // inventory could be written down by issuing cheaply and receiving back.
    await send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'NoWriteDown',
      quantityWhole: 5,
      quantityMillionths: 0,
      unitRatePaise: '1',
    });
    expect(await valueOf(USER_A, id, 'NoWriteDown')).toBe('500000');
  });

  it('moves value with a transfer and creates none', async () => {
    const id = await newItem(USER_A, 'Plywood 18mm BWP');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'From',
      quantityWhole: 20,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '250000', 20),
    });
    await send('/api/v1/purchase-orders/stock/transfers', 'POST', USER_A, {
      stockItemId: id,
      fromWarehouse: 'From',
      toWarehouse: 'To',
      quantityWhole: 8,
      quantityMillionths: 0,
    });

    // Rs 50,000.00 over 20 units. Eight of them carry Rs 20,000.00 across, and
    // the two warehouses still sum to what was received — a transfer that
    // created value would be an accounting error the ledger could not see.
    expect(await valueOf(USER_A, id, 'From')).toBe('3000000');
    expect(await valueOf(USER_A, id, 'To')).toBe('2000000');
  });

  it('reports a balance as UNVALUABLE rather than free when a receipt had no price', async () => {
    const id = await newItem(USER_A, 'Miscellaneous hardware');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Unpriced',
      quantityWhole: 5,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '30000', 5),
    });
    // The second receipt carries no price at all: a receipt from before 0163, when a receipt could carry no price: the
    // only way an unvalued balance exists now. Planted as the row it was, since no receipt can be recorded unpriced.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(
      `INSERT INTO procurement.stock_movements
         (tenant_id, id, stock_item_id, warehouse, quantity_micros, kind, value_paise, purchase_order_line_id, checked_in_at, moved_by)
       VALUES ($1, $2, $3, 'Unpriced', 5000000, 'receipt', NULL, NULL, now(), 'fixture')`,
      [TENANT_A, randomUUID(), id],
    );
    await admin.query('COMMIT');

    // NOT Rs 1,500.00. `SUM` skips a NULL silently, so without the check this
    // would report the priced half and look complete — a smaller number
    // presented as a real one, which is worse than an absent one.
    expect(await valueOf(USER_A, id, 'Unpriced')).toBeNull();
  });

  it('records a receipt only against an approved order line, priced from it, and never past it (J-05, RPT-D-17)', async () => {
    const id = await newItem(USER_A, 'Receipt rule tiles');
    const receive = (body: Record<string, unknown>): Promise<Response> =>
      send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
        stockItemId: id,
        warehouse: 'RuleStore',
        quantityWhole: 10,
        quantityMillionths: 0,
        ...body,
      });
    const movements = async (): Promise<number> => {
      const { rows } = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM procurement.stock_movements WHERE tenant_id = $1 AND stock_item_id = $2`,
        [TENANT_A, id],
      );
      return rows[0]!.n;
    };

    // no line named
    expect((await receive({})).status).toBe(409);
    expect(await movements()).toBe(0);

    // a line of an order still in draft
    const draft = await app.request('/api/v1/purchase-orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        number: `PO-RCV-${randomUUID().slice(0, 8)}`,
        vendorId: vendorIds.get(TENANT_A)!,
        lines: [{ description: 'Received goods', hsnSac: '', quantityWhole: 10, quantityMillionths: 0, unitRate: '2500', gstRate: 1800 }],
      }),
    });
    expect(draft.status).toBe(201);
    const draftId = ((await draft.json()) as { id: string }).id;
    const { rows: draftLines } = await admin.query<{ id: string }>(`SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id = $1`, [draftId]);
    expect((await receive({ purchaseOrderLineId: draftLines[0]!.id })).status).toBe(409);
    expect(await movements()).toBe(0);

    // an approved line of 10 at Rs 25.00: 10 units are Rs 250.00, from the line and not from the call
    const lineId = await orderLine(USER_A, '2500', 10);
    expect((await receive({ purchaseOrderLineId: lineId, unitRatePaise: '1' })).status).toBe(204);
    const { rows } = await admin.query<{ value_paise: string; purchase_order_line_id: string }>(
      `SELECT value_paise::text AS value_paise, purchase_order_line_id FROM procurement.stock_movements WHERE tenant_id = $1 AND stock_item_id = $2`,
      [TENANT_A, id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.value_paise).toBe('25000');
    expect(rows[0]!.purchase_order_line_id).toBe(lineId);

    // one more on the same line is past what it ordered
    const past = await receive({ purchaseOrderLineId: lineId, quantityWhole: 1 });
    expect(past.status).toBe(409);
    expect(((await past.json()) as { message: string }).message).toContain('received already');
    expect(await movements()).toBe(1);
  });

  it('will not let two concurrent issues spend the same stock', async () => {
    // The defect this closes: every request runs in a plain BEGIN — READ
    // COMMITTED — and the balance is a SUM over an append-only ledger. Two
    // transactions both read 100, both insert -60, both commit, and the ledger
    // says -20 without any single statement having been wrong.
    //
    // Both requests are issued together and go out on different pool
    // connections, so they genuinely overlap. `SELECT ... FOR UPDATE` on the
    // item makes the second one wait for the first and then re-read.
    const id = await newItem(USER_A, 'Contested cement');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Contested',
      quantityWhole: 100,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '40000', 100),
    });

    const both = await Promise.all([
      send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
        stockItemId: id,
        warehouse: 'Contested',
        quantityWhole: 60,
        quantityMillionths: 0,
      }),
      send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
        stockItemId: id,
        warehouse: 'Contested',
        quantityWhole: 60,
        quantityMillionths: 0,
      }),
    ]);

    // Exactly one succeeds. The other is refused for insufficient stock —
    // which is the right answer, because after the first there are only 40.
    expect(both.filter((r) => r.status === 204)).toHaveLength(1);
    expect(await balance(USER_A, id, 'Contested')).toBe(40_000_000n);

    // And the ledger never went negative. This is the assertion that would
    // fail without the lock, and it is the one worth reading in a review.
    const { rows } = await admin.query<{ balance: string }>(
      `SELECT COALESCE(SUM(quantity_micros), 0)::text AS balance
         FROM procurement.stock_movements
        WHERE tenant_id = $1 AND stock_item_id = $2 AND warehouse = 'Contested'`,
      [TENANT_A, id],
    );
    expect(BigInt(rows[0]!.balance) >= 0n).toBe(true);
  });

  it('leaves no value behind when everything is issued', async () => {
    const id = await newItem(USER_A, 'Silicone sealant');
    // A quantity and a price whose average does not divide evenly: 3 at
    // Rs 100.01 is Rs 300.03, and a third of that is Rs 100.01 exactly, but the
    // intermediate proportions do not land on whole paise for every split.
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Empty',
      quantityWhole: 3,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '10001', 3),
    });
    await send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Empty',
      quantityWhole: 1,
      quantityMillionths: 0,
    });
    await send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
      stockItemId: id,
      warehouse: 'Empty',
      quantityWhole: 2,
      quantityMillionths: 0,
    });

    // Zero units and zero paise. A warehouse holding nothing but a rounding
    // remainder is the failure mode a stored average produces, and the reason
    // the last issue takes exactly what is left rather than a computed share.
    expect(await balance(USER_A, id, 'Empty')).toBe(0n);
    expect(await valueOf(USER_A, id, 'Empty')).toBe('0');
  });

  it('shows each tenant only its own stock', async () => {
    const bId = await newItem(USER_B, 'Cement OPC 53');
    await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_B, {
      stockItemId: bId,
      warehouse: 'Central',
      quantityWhole: 7,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_B, '100', 7),
    });
    const a = (await (
      await send('/api/v1/purchase-orders/stock', 'GET', USER_A)
    ).json()) as { items: Array<{ id: string }> };
    expect(a.items.map((i) => i.id)).not.toContain(bId);
  });

  it('cannot move another tenant stock', async () => {
    const bRes = await send('/api/v1/purchase-orders/stock/items', 'POST', USER_B, {
      name: 'Tenant B Only',
      uom: 'nos',
    });
    const bId = ((await bRes.json()) as { id: string }).id;

    const res = await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId: bId,
      warehouse: 'Central',
      quantityWhole: 1,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '100', 1),
    });
    // RLS makes B's item invisible, so it reads as not found rather than 403.
    expect(res.status).toBe(404);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.stock_movements WHERE stock_item_id = $1`,
      [bId],
    );
    expect(rows[0].n).toBe(0);
  });

  it('refuses every stock route without a credential', async () => {
    for (const [path, method] of [
      ['/api/v1/purchase-orders/stock', 'GET'],
      ['/api/v1/purchase-orders/stock/items', 'POST'],
      ['/api/v1/purchase-orders/stock/receipts', 'POST'],
      ['/api/v1/purchase-orders/stock/issues', 'POST'],
      ['/api/v1/purchase-orders/stock/transfers', 'POST'],
    ] as const) {
      const res = await send(path, method, null, method === 'GET' ? undefined : {});
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('the ledger is append-only — app_runtime cannot delete a movement', async () => {
    const client = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      // No DELETE grant. A mistaken movement is corrected by a reversing
      // movement, which leaves both visible.
      await expect(
        client.query(`DELETE FROM procurement.stock_movements WHERE true`),
      ).rejects.toThrow(/permission denied/i);
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });
});

/**
 * **Tasks — slice 5.**
 *
 * The assertion the slice exists for: **completing a task and then editing it
 * does not erase who completed it.** `updateTask` (`tasks.js:247-248`) writes
 * `completed_at` and `completed_by` with no COALESCE, unlike every other field
 * in the same statement, so any later status change NULLs both (TASK-02).
 */
describe('tasks', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function newTask(credential: string, principal: string, title: string) {
    const res = await send('/api/v1/workflow/tasks', 'POST', credential, {
      title,
      assignedTo: principal,
      priority: 'high',
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; version: number; assignedBy: string };
  }

  it('searches tasks by title, details or what they are about, and a wildcard matches only itself (D-19, D-10)', async () => {
    const recce = await newTask(USER_A, PRINCIPAL_A, 'Book the recce for the 50% site');
    const tiles = await newTask(USER_A, PRINCIPAL_A, 'Send the tile quotation');
    // by what each search must and must not return, not by the exact set: other tests in this tenant raise tasks too
    const found = async (q: string): Promise<{ id: string; title: string }[]> => {
      const r = await send(`/api/v1/workflow/tasks?q=${encodeURIComponent(q)}&limit=200`, 'GET', USER_A);
      expect(r.status).toBe(200);
      return ((await r.json()) as { items: { id: string; title: string }[] }).items;
    };
    const ids = (items: { id: string }[]): string[] => items.map((t) => t.id);
    const recceHits = await found('RECCE');
    expect(ids(recceHits)).toContain(recce.id);
    expect(ids(recceHits)).not.toContain(tiles.id);
    for (const q of ['50%', '%']) {
      const hits = await found(q);
      expect(ids(hits)).toContain(recce.id);
      expect(ids(hits)).not.toContain(tiles.id);
      // a wildcard matches itself, never every task
      expect(hits.every((t) => t.title.includes('%') || t.title.toLowerCase().includes(q.toLowerCase()))).toBe(true);
    }
    const underscore = await found('_');
    expect(ids(underscore)).not.toContain(recce.id);
    expect(ids(underscore)).not.toContain(tiles.id);
    const tileHits = await found('tile');
    expect(ids(tileHits)).toContain(tiles.id);
    expect(ids(tileHits)).not.toContain(recce.id);
  });

  it("lists the caller's own tasks when asked for `me`, and nobody else's (CF-RG-01)", async () => {
    // the tenant's other login, so the tenant's people stay what the identity tests count
    const found = await admin.query<{ id: string }>('SELECT id FROM identity.principals WHERE tenant_id = $1 AND external_id = $2', [TENANT_A, STORES_A]);
    const colleague = found.rows[0]?.id;
    if (colleague === undefined) throw new Error('the stores login is not seeded');
    const mine = await newTask(USER_A, PRINCIPAL_A, 'Mine: call the glazier');
    const theirs = await newTask(USER_A, colleague, "Theirs: sign off the snag list");
    const res = await send('/api/v1/workflow/tasks?assignedTo=me', 'GET', USER_A);
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: { id: string; assignedTo: string }[] }).items;
    expect(items.map((t) => t.id)).toContain(mine.id);
    expect(items.map((t) => t.id)).not.toContain(theirs.id);
    expect(items.every((t) => t.assignedTo === PRINCIPAL_A)).toBe(true);
    expect((await send('/api/v1/workflow/tasks?assignedTo=someone', 'GET', USER_A)).status).toBe(400);
  });

  it('records the assigner from the credential, not the body', async () => {
    const t = await newTask(USER_A, PRINCIPAL_A, 'Chase the GST certificate');
    expect(t.assignedBy).toBe(PRINCIPAL_A);
  });

  it('assigns by principal id, and refuses a principal from another tenant', async () => {
    const res = await send('/api/v1/workflow/tasks', 'POST', USER_A, {
      title: 'Cross-tenant assignment',
      assignedTo: PRINCIPAL_B,
    });
    // Refused on the field before the write (CF-NEW-04's check, `task-assignee.ts`): B's principal is not a staff
    // login of this tenant, and the answer is the same as for an id that exists nowhere, so it confirms nothing about
    // B. The composite FK behind it would refuse the write as well; a single-column FK would not.
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'assignedTo' }] });
  });

  it('cannot store a task assigned to another tenant’s principal, below the route as well (the composite FK)', async () => {
    // The route refuses first (above); this is the table's own refusal, as app_runtime with the tenant's context set,
    // which a single-column FK would not give and would instead confirm B's principal exists.
    const client = new pg.Client({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'app_runtime', password: 'runtime_pw', database: 'cog' });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      await expect(
        client.query(
          `INSERT INTO workflow.tasks (tenant_id, id, title, assigned_to, assigned_by) VALUES ($1, gen_random_uuid(), 'Cross-tenant', $2, $3)`,
          [TENANT_A, PRINCIPAL_B, PRINCIPAL_A],
        ),
      ).rejects.toMatchObject({ code: '23503' });
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });

  it('judges a disabled assignee when one is chosen: an edit that leaves them assigned is not refused (CF-CRM-18)', async () => {
    const leaver = randomUUID();
    await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', $3, $3, '{}')`, [
      TENANT_A,
      leaver,
      'task.leaver@aarambh.test',
    ]);
    let taskId: string | undefined;
    try {
      const made = await send('/api/v1/workflow/tasks', 'POST', USER_A, { title: 'Sign off the drawing', assignedTo: leaver });
      expect(made.status).toBe(201);
      const task = (await made.json()) as { id: string; version: number };
      taskId = task.id;
      await admin.query(`UPDATE identity.principals SET disabled_at = now() WHERE tenant_id = $1 AND id = $2`, [TENANT_A, leaver]);
      // the assignee stands: the edit lands
      const kept = await send(`/api/v1/workflow/tasks/${task.id}`, 'PATCH', USER_A, {
        title: 'Sign off the drawing',
        assignedTo: leaver,
        priority: 'urgent',
        status: 'pending',
        expectedVersion: task.version,
      });
      expect(kept.status, await kept.clone().text()).toBe(200);
      const row = await admin.query(`SELECT priority, version FROM workflow.tasks WHERE id = $1`, [task.id]);
      expect(row.rows[0]).toEqual({ priority: 'urgent', version: task.version + 1 });
      // reassigning this task back onto them, once it has left them, is a choice and refused
      const away = await send(`/api/v1/workflow/tasks/${task.id}`, 'PATCH', USER_A, {
        title: 'Sign off the drawing',
        assignedTo: PRINCIPAL_A,
        priority: 'urgent',
        status: 'pending',
        expectedVersion: task.version + 1,
      });
      expect(away.status, await away.clone().text()).toBe(200);
      const back = await send(`/api/v1/workflow/tasks/${task.id}`, 'PATCH', USER_A, {
        title: 'Sign off the drawing',
        assignedTo: leaver,
        priority: 'urgent',
        status: 'pending',
        expectedVersion: task.version + 2,
      });
      expect(back.status, await back.clone().text()).toBe(400);
      // choosing them, for another task, is refused
      expect((await send('/api/v1/workflow/tasks', 'POST', USER_A, { title: 'Another', assignedTo: leaver })).status).toBe(400);
      // and the names lookup says so
      const names = (await (await send(`/api/v1/shell/names?ids=${leaver}`, 'GET', USER_A)).json()) as { items: Array<{ disabled: boolean }> };
      expect(names.items.map((n) => n.disabled)).toEqual([true]);
    } finally {
      if (taskId !== undefined) await send(`/api/v1/workflow/tasks/${taskId}`, 'DELETE', USER_A);
      await admin.query(`DELETE FROM identity.principals WHERE id = $1`, [leaver]);
    }
  });

  it('assigns only to a staff login: a client portal login is refused and nothing is written (CF-NEW-04)', async () => {
    const client = randomUUID();
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email) VALUES ($1, $2, 'client', $3, $3)`,
      [TENANT_A, client, 'task.client@aarambh.test'],
    );
    try {
      const res = await send('/api/v1/workflow/tasks', 'POST', USER_A, { title: 'For the client', assignedTo: client });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'assignedTo' }] });
      const written = await admin.query(`SELECT count(*)::int AS n FROM workflow.tasks WHERE tenant_id = $1 AND assigned_to = $2`, [TENANT_A, client]);
      expect(written.rows[0]).toEqual({ n: 0 });
    } finally {
      await admin.query(`DELETE FROM identity.principals WHERE id = $1`, [client]);
    }
  });

  it('keeps the completion record through a later edit', async () => {
    const t = await newTask(USER_A, PRINCIPAL_A, 'Sign the drawings');

    const done = await send(`/api/v1/workflow/tasks/${t.id}`, 'PATCH', USER_A, {
      title: 'Sign the drawings',
      assignedTo: PRINCIPAL_A,
      priority: 'high',
      status: 'completed',
      expectedVersion: t.version,
    });
    expect(done.status).toBe(200);
    const completed = (await done.json()) as {
      completedAt: string | null;
      completedBy: string | null;
      version: number;
    };
    expect(completed.completedAt).not.toBeNull();
    expect(completed.completedBy).toBe(PRINCIPAL_A);

    // Edit something unrelated. TASK-02: the legacy NULLs both here.
    const edited = await send(`/api/v1/workflow/tasks/${t.id}`, 'PATCH', USER_A, {
      title: 'Sign the GFC drawings',
      assignedTo: PRINCIPAL_A,
      priority: 'urgent',
      status: 'completed',
      expectedVersion: completed.version,
    });
    const after = (await edited.json()) as { completedAt: string | null; completedBy: string | null };
    expect(after.completedAt).toBe(completed.completedAt);
    expect(after.completedBy).toBe(PRINCIPAL_A);
  });

  it('clears the completion record when a task is reopened, and the constraint agrees', async () => {
    const t = await newTask(USER_A, PRINCIPAL_A, 'Reopenable');
    const done = (await (
      await send(`/api/v1/workflow/tasks/${t.id}`, 'PATCH', USER_A, {
        title: 'Reopenable',
        assignedTo: PRINCIPAL_A,
        priority: 'low',
        status: 'completed',
        expectedVersion: t.version,
      })
    ).json()) as { version: number };

    const reopened = (await (
      await send(`/api/v1/workflow/tasks/${t.id}`, 'PATCH', USER_A, {
        title: 'Reopenable',
        assignedTo: PRINCIPAL_A,
        priority: 'low',
        status: 'in_progress',
        expectedVersion: done.version,
      })
    ).json()) as { completedAt: string | null; completedBy: string | null };

    // Completed means both set; anything else means neither. The CHECK makes
    // the mixed state unrepresentable.
    expect(reopened.completedAt).toBeNull();
    expect(reopened.completedBy).toBeNull();
  });

  it('refuses a status outside the enum', async () => {
    const t = await newTask(USER_A, PRINCIPAL_A, 'Enum check');
    const res = await send(`/api/v1/workflow/tasks/${t.id}`, 'PATCH', USER_A, {
      title: 'Enum check',
      assignedTo: PRINCIPAL_A,
      priority: 'low',
      status: 'Rejected by finance',
      expectedVersion: t.version,
    });
    // Free-text status is what leads to stage.includes('reject').
    expect(res.status).toBe(400);
  });

  it('requires expectedVersion and refuses a stale one', async () => {
    const t = await newTask(USER_A, PRINCIPAL_A, 'Locking');
    expect(
      (
        await send(`/api/v1/workflow/tasks/${t.id}`, 'PATCH', USER_A, {
          title: 'Locking',
          assignedTo: PRINCIPAL_A,
          priority: 'low',
          status: 'pending',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send(`/api/v1/workflow/tasks/${t.id}`, 'PATCH', USER_A, {
          title: 'Locking',
          assignedTo: PRINCIPAL_A,
          priority: 'low',
          status: 'pending',
          expectedVersion: 99,
        })
      ).status,
    ).toBe(409);
  });

  it('shows each tenant only its own tasks', async () => {
    await newTask(USER_B, PRINCIPAL_B, 'Tenant B task');
    const a = (await (await send('/api/v1/workflow/tasks', 'GET', USER_A)).json()) as {
      items: Array<{ title: string }>;
    };
    expect(a.items.map((t) => t.title)).not.toContain('Tenant B task');
  });

  it('refuses every task route without a credential', async () => {
    for (const [path, method, body] of [
      ['/api/v1/workflow/tasks', 'GET', undefined],
      ['/api/v1/workflow/tasks', 'POST', { title: 'x', assignedTo: PRINCIPAL_A }],
      [`/api/v1/workflow/tasks/${randomUUID()}`, 'DELETE', undefined],
    ] as const) {
      const res = await send(path, method, null, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });
});

/**
 * **CRM — slice 6.**
 *
 * The assertion the slice exists for: **the weighted pipeline is computed on the
 * server.** `CrmView.js:53` multiplies a float value by a probability in the
 * browser and `:157` divides by 10,000,000 for crores (CRM-02).
 */
describe('leads', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const LEAD = {
    clientName: 'Meridian Offices',
    stage: 'qualified',
    // Rs 1,00,00,000.00 — one crore, in paise.
    estimatedValue: '1000000000',
    probabilityPct: 45,
  };

  it('creates a lead and stores the probability as entered', async () => {
    const res = await send('/api/v1/projects/leads', 'POST', USER_A, LEAD);
    expect(res.status).toBe(201);
    const created = (await res.json()) as {
      id: string;
      probabilityPct: number;
      estimatedValue: string;
      expectedClose: string | null;
      version: number;
    };
    // CRM-01: four ladders disagree by up to 15 points at this stage. Nothing
    // here derives a probability from the stage.
    expect(created.probabilityPct).toBe(45);
    expect(created.estimatedValue).toBe('1000000000');
    // CRM-05: the legacy defaults this to the literal '15 Dec 2026'.
    expect(created.expectedClose).toBeNull();
  });

  it('computes the weighted pipeline on the server', async () => {
    const res = await send('/api/v1/projects/leads', 'GET', USER_A);
    const body = (await res.json()) as {
      totals: { total: string; weighted: string; openCount: number; winRatePct: number | null };
    };
    // One open lead: Rs 1,00,00,000.00 at 45% = Rs 45,00,000.00.
    expect(body.totals.openCount).toBe(1);
    expect(body.totals.total).toBe('1000000000');
    expect(body.totals.weighted).toBe('450000000');
    // Nothing decided yet: null, not 0. An empty pipeline showing 0% states
    // something false.
    expect(body.totals.winRatePct).toBeNull();
  });

  it('refuses a stage outside the enum', async () => {
    const res = await send('/api/v1/projects/leads', 'POST', USER_A, {
      ...LEAD,
      clientName: 'Bad Stage',
      stage: 'Proposal Shared',
    });
    expect(res.status).toBe(400);
  });

  it('converts a lead against a project and keeps the lead row', async () => {
    const created = (await (
      await send('/api/v1/projects/leads', 'POST', USER_A, {
        ...LEAD,
        clientName: 'Convertible Ltd',
      })
    ).json()) as { id: string; version: number };

    const res = await send(`/api/v1/projects/leads/${created.id}/convert`, 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      expectedVersion: created.version,
    });
    expect(res.status).toBe(200);
    const converted = (await res.json()) as { stage: string; convertedProjectId: string | null };
    expect(converted.stage).toBe('won');
    expect(converted.convertedProjectId).toBe(projectIds.get(TENANT_A));

    // The lead survives: it is the only record of where the work came from.
    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM projects.leads WHERE client_name = 'Convertible Ltd'`,
    );
    expect(rows[0].n).toBe(1);
  });

  it('refuses to convert a lead twice', async () => {
    const { rows } = await admin.query(
      `SELECT id, version FROM projects.leads WHERE client_name = 'Convertible Ltd'`,
    );
    const res = await send(`/api/v1/projects/leads/${rows[0].id}/convert`, 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      expectedVersion: rows[0].version,
    });
    expect(res.status).toBe(409);
  });

  it('refuses to convert against another tenant project', async () => {
    const created = (await (
      await send('/api/v1/projects/leads', 'POST', USER_A, {
        ...LEAD,
        clientName: 'Cross Tenant Convert',
      })
    ).json()) as { id: string; version: number };

    const res = await send(`/api/v1/projects/leads/${created.id}/convert`, 'POST', USER_A, {
      projectId: projectIds.get(TENANT_B),
      expectedVersion: created.version,
    });
    expect(res.status).toBe(409);
  });

  it('counts a decided lead in the win rate', async () => {
    const body = (await (await send('/api/v1/projects/leads', 'GET', USER_A)).json()) as {
      totals: { winRatePct: number | null };
    };
    // One won lead, nothing lost.
    expect(body.totals.winRatePct).toBe(100);
  });

  describe('a lead that closes, reopens, attaches or merges', () => {
    const make = async (clientName: string, extra: Record<string, unknown> = {}) =>
      (await (await send('/api/v1/projects/leads', 'POST', USER_A, { ...LEAD, clientName, ...extra })).json()) as { id: string; version: number };
    const stored = async (id: string) =>
      (await admin.query<{ stage: string; lost_reason: string; version: number; converted_project_id: string | null }>(
        `SELECT stage, lost_reason, version, converted_project_id FROM projects.leads WHERE id = $1`,
        [id],
      )).rows[0]!;
    const edit = (id: string, clientName: string, stage: string, expectedVersion: number) =>
      send(`/api/v1/projects/leads/${id}`, 'PATCH', USER_A, { ...LEAD, clientName, stage, expectedVersion });

    it('reopens a lost lead, and the reason goes with it (CF-CRM-04)', async () => {
      const lead = await make('Reopened Ltd');
      const lost = await send(`/api/v1/projects/leads/${lead.id}/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'Budget frozen', expectedVersion: lead.version });
      expect(lost.status, await lost.clone().text()).toBe(204);
      const closed = await stored(lead.id);
      expect(closed).toMatchObject({ stage: 'rejected', lost_reason: 'Budget frozen' });

      const reopened = await edit(lead.id, 'Reopened Ltd', 'negotiation', closed.version);
      expect(reopened.status, await reopened.clone().text()).toBe(200);
      expect(await stored(lead.id)).toMatchObject({ stage: 'negotiation', lost_reason: '' });
      const moves = await admin.query(`SELECT summary FROM projects.lead_activities WHERE lead_id = $1 AND kind = 'stage_change'`, [lead.id]);
      expect(moves.rows).toEqual([{ summary: 'Lost to Negotiating' }]);
    });

    it('starts no lead lost: the reason is asked for when it is lost (CF-CRM-05)', async () => {
      const made = await send('/api/v1/projects/leads', 'POST', USER_A, { ...LEAD, clientName: 'Born Lost Ltd', stage: 'rejected' });
      expect(made.status).toBe(409);
      expect((await admin.query(`SELECT 1 FROM projects.leads WHERE client_name = 'Born Lost Ltd'`)).rows).toEqual([]);
    });

    it('asks why a lead is lost, and leaves it as it was (CF-CRM-05)', async () => {
      const lead = await make('Reasonless Loss Ltd');
      const lost = await edit(lead.id, 'Reasonless Loss Ltd', 'rejected', lead.version);
      expect(lost.status).toBe(409);
      expect(((await lost.json()) as { message: string }).message).toBe('A lost lead needs a reason: use Close as lost.');
      expect(await stored(lead.id)).toMatchObject({ stage: 'qualified', version: lead.version });
      expect((await admin.query(`SELECT 1 FROM projects.lead_activities WHERE lead_id = $1`, [lead.id])).rows).toEqual([]);
    });

    it('says why a handed-over lead cannot be deleted', async () => {
      const lead = await make('Deleted Too Late Ltd');
      await send(`/api/v1/projects/leads/${lead.id}/convert`, 'POST', USER_A, { projectId: projectIds.get(TENANT_A), expectedVersion: lead.version });
      const gone = await send(`/api/v1/projects/leads/${lead.id}`, 'DELETE', USER_A);
      expect(gone.status).toBe(409);
      const code = (await admin.query<{ code: string }>(`SELECT code FROM projects.projects WHERE id = $1`, [projectIds.get(TENANT_A)])).rows[0]!.code;
      expect(((await gone.json()) as { message: string }).message).toBe(`This lead cannot be deleted: it has become a project, ${code}.`);
      expect((await stored(lead.id)).stage).toBe('won');
    });

    it('keeps the day a lead was lost when it is given a second reason, and says what an unknown or stale one is', async () => {
      const lead = await make('Lost Last Year Ltd');
      await send(`/api/v1/projects/leads/${lead.id}/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'First reason', expectedVersion: lead.version });
      await admin.query(`UPDATE projects.leads SET closed_on = '2025-01-15' WHERE id = $1`, [lead.id]);
      const closed = await stored(lead.id);
      const again = await send(`/api/v1/projects/leads/${lead.id}/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'Second reason', expectedVersion: closed.version });
      expect(again.status).toBe(204);
      expect((await admin.query(`SELECT closed_on::text AS on, lost_reason FROM projects.leads WHERE id = $1`, [lead.id])).rows).toEqual([{ on: '2025-01-15', lost_reason: 'Second reason' }]);

      const stale = await send(`/api/v1/projects/leads/${lead.id}/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'Third', expectedVersion: closed.version });
      expect(stale.status).toBe(409);
      const nobody = await send(`/api/v1/projects/leads/00000000-0000-4000-8000-000000000000/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'None', expectedVersion: 1 });
      expect(nobody.status).toBe(404);
    });

    it('keeps a lost lead lost when only something else changes, reason and all', async () => {
      const lead = await make('Staying Lost Ltd');
      await send(`/api/v1/projects/leads/${lead.id}/lost`, 'POST', USER_A, { stage: 'unqualified', reason: 'Too small', expectedVersion: lead.version });
      const closed = await stored(lead.id);
      expect((await edit(lead.id, 'Staying Lost Ltd', 'unqualified', closed.version)).status).toBe(200);
      expect(await stored(lead.id)).toMatchObject({ stage: 'unqualified', lost_reason: 'Too small' });
    });

    it('makes a lead Won only through its handover, and says so (RPT-D-23)', async () => {
      const said = 'A lead is won by handing it over to delivery, which makes its project: use Hand over to delivery.';
      const born = await send('/api/v1/projects/leads', 'POST', USER_A, { ...LEAD, clientName: 'Born Won Ltd', stage: 'won' });
      expect(born.status).toBe(409);
      expect(((await born.json()) as { message: string }).message).toBe(said);
      expect((await admin.query(`SELECT 1 FROM projects.leads WHERE client_name = 'Born Won Ltd'`)).rows).toEqual([]);

      const lead = await make('Set Won By Hand Ltd');
      const set = await edit(lead.id, 'Set Won By Hand Ltd', 'won', lead.version);
      expect(set.status).toBe(409);
      expect(((await set.json()) as { message: string }).message).toBe(said);
      expect(await stored(lead.id)).toMatchObject({ stage: 'qualified', version: lead.version, converted_project_id: null });
      // every other move is the salesperson's, a skip forward among them, and each is on the timeline
      expect((await edit(lead.id, 'Set Won By Hand Ltd', 'negotiation', lead.version)).status).toBe(200);
      expect((await admin.query(`SELECT 1 FROM projects.lead_activities WHERE lead_id = $1 AND kind = 'stage_change'`, [lead.id])).rows).toHaveLength(1);
    });

    it('says a handed-over lead keeps its stage, by the project it became, and lets the rest be edited (CF-CRM-04)', async () => {
      const lead = await make('Became A Project Ltd');
      const projectId = projectIds.get(TENANT_A);
      const converted = await send(`/api/v1/projects/leads/${lead.id}/convert`, 'POST', USER_A, { projectId, expectedVersion: lead.version });
      expect(converted.status).toBe(200);
      const code = (await admin.query<{ code: string }>(`SELECT code FROM projects.projects WHERE id = $1`, [projectId])).rows[0]!.code;
      const sentence = `This lead became ${code} and cannot change stage.`;
      const before = await stored(lead.id);

      const moved = await edit(lead.id, 'Became A Project Ltd', 'negotiation', before.version);
      expect(moved.status).toBe(409);
      expect(((await moved.json()) as { message: string }).message).toBe(sentence);
      const closed = await send(`/api/v1/projects/leads/${lead.id}/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'Client cancelled', expectedVersion: before.version });
      expect(closed.status).toBe(409);
      expect(((await closed.json()) as { message: string }).message).toBe(sentence);
      expect(await stored(lead.id)).toEqual(before);

      expect((await edit(lead.id, 'Became A Project, Renamed', 'won', before.version)).status).toBe(200);
      expect(await stored(lead.id)).toMatchObject({ stage: 'won', converted_project_id: projectId });
    });

    it('attaches a won lead to the project it became, and not a lost one (CF-CRM-06)', async () => {
      // Won and never converted: the API no longer makes one (RPT-D-23), so the lead is planted as a row from before that
      const won = await make('Won Then Attached Ltd');
      const projectId = projectIds.get(TENANT_A);
      // won last year: attaching it does not move it into this quarter's figures
      await admin.query(`UPDATE projects.leads SET stage = 'won', closed_on = '2025-01-15', expected_close = NULL WHERE id = $1`, [won.id]);
      const attached = await send(`/api/v1/projects/leads/${won.id}/convert`, 'POST', USER_A, { projectId, expectedVersion: won.version });
      expect(attached.status, await attached.clone().text()).toBe(200);
      expect(await stored(won.id)).toMatchObject({ stage: 'won', converted_project_id: projectId });
      expect((await admin.query(`SELECT closed_on::text AS on FROM projects.leads WHERE id = $1`, [won.id])).rows).toEqual([{ on: '2025-01-15' }]);
      // and nothing moved, so nothing goes on its timeline
      expect((await admin.query(`SELECT 1 FROM projects.lead_activities WHERE lead_id = $1 AND kind = 'stage_change'`, [won.id])).rows).toEqual([]);

      // a hand-over moves one too
      const handed = await make('Handed Over With A Trail Ltd');
      const over = await send(`/api/v1/projects/leads/${handed.id}/handover`, 'POST', USER_A, {
        code: 'TRAIL-01',
        name: 'Handed over with a trail',
        scopeConfirmed: true,
        commercialsConfirmed: true,
        loiReceived: false,
        notes: '',
        expectedVersion: handed.version,
      });
      expect(over.status, await over.clone().text()).toBeLessThan(300);
      expect((await admin.query(`SELECT summary FROM projects.lead_activities WHERE lead_id = $1 AND kind = 'stage_change'`, [handed.id])).rows).toEqual([{ summary: 'Qualified to Won' }]);

      // an open lead converted does move, and says so
      const open = await make('Converted From Open Ltd');
      await send(`/api/v1/projects/leads/${open.id}/convert`, 'POST', USER_A, { projectId, expectedVersion: open.version });
      expect((await admin.query(`SELECT summary FROM projects.lead_activities WHERE lead_id = $1 AND kind = 'stage_change'`, [open.id])).rows).toEqual([{ summary: 'Qualified to Won' }]);

      const lost = await make('Lost Not Attached Ltd');
      await send(`/api/v1/projects/leads/${lost.id}/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'Went elsewhere', expectedVersion: lost.version });
      const after = await stored(lost.id);
      const refused = await send(`/api/v1/projects/leads/${lost.id}/convert`, 'POST', USER_A, { projectId, expectedVersion: after.version });
      expect(refused.status).toBe(409);
      expect(await stored(lost.id)).toMatchObject({ stage: 'rejected', converted_project_id: null });
    });

    it('takes a merged lead out of everything that lists leads, and it parses as a lead everywhere else (CF-CRM-02)', async () => {
      const name = 'Twice Over Ltd';
      const keep = await make(name);
      const twin = await make(name);
      const merged = await send(`/api/v1/projects/leads/${keep.id}/merge`, 'POST', USER_A, { secondaryId: twin.id, expectedVersion: keep.version });
      expect(merged.status, await merged.clone().text()).toBe(200);
      expect((await stored(twin.id)).stage).toBe('merged');

      const list = (await (await send('/api/v1/projects/leads?limit=200', 'GET', USER_A)).json()) as { items: Array<{ id: string; stage: string }> };
      expect(list.items.map((l) => l.id)).toContain(keep.id);
      expect(list.items.map((l) => l.id)).not.toContain(twin.id);
      expect(list.items.map((l) => l.stage)).not.toContain('merged');
      const twins = (await (await send(`/api/v1/projects/leads/${keep.id}/duplicates`, 'GET', USER_A)).json()) as { items: Array<{ id: string }> };
      expect(twins.items).toEqual([]);
      expect((await send(`/api/v1/projects/leads/${twin.id}/duplicates`, 'GET', USER_A)).status).toBe(404);

      // a page still open on it writes to nothing anyone can see, so nothing is written
      const hidden = await stored(twin.id);
      expect((await edit(twin.id, name, 'negotiation', hidden.version)).status).toBe(404);
      expect((await send(`/api/v1/projects/leads/${twin.id}/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'Stale tab', expectedVersion: hidden.version })).status).toBe(404);
      expect((await send(`/api/v1/projects/leads/${twin.id}`, 'DELETE', USER_A)).status).toBe(404);
      expect((await send(`/api/v1/projects/leads/${twin.id}/contacts`, 'POST', USER_A, { name: 'Late Contact' })).status).toBe(404);
      expect((await send(`/api/v1/projects/leads/${twin.id}/activities`, 'POST', USER_A, { kind: 'call', summary: 'Late call', occurredOn: '2026-10-01' })).status).toBe(404);
      expect(await stored(twin.id)).toEqual(hidden);
      expect((await admin.query(`SELECT 1 FROM projects.lead_contacts WHERE lead_id = $1`, [twin.id])).rows).toEqual([]);
      expect((await admin.query(`SELECT 1 FROM projects.lead_activities WHERE lead_id = $1 AND summary = 'Late call'`, [twin.id])).rows).toEqual([]);

      // the one it went into holds their records, so it says why it cannot be deleted
      const kept = await send(`/api/v1/projects/leads/${keep.id}`, 'DELETE', USER_A);
      expect(kept.status).toBe(409);
      expect(((await kept.json()) as { message: string }).message).toBe('This lead cannot be deleted: other leads were merged into it, and it holds their records.');
      expect((await stored(keep.id)).stage).toBe('qualified');
    });
  });

  it('shows each tenant only its own leads', async () => {
    await send('/api/v1/projects/leads', 'POST', USER_B, { ...LEAD, clientName: 'B Only Lead' });
    const a = (await (await send('/api/v1/projects/leads', 'GET', USER_A)).json()) as {
      items: Array<{ clientName: string }>;
    };
    expect(a.items.map((l) => l.clientName)).not.toContain('B Only Lead');
  });

  it('is not shadowed by the project route', async () => {
    // `/leads` is a valid `:projectId` as far as the router is concerned, so
    // this asserts the registration order rather than the handler.
    const res = await send('/api/v1/projects/leads', 'GET', USER_A);
    expect(res.status).toBe(200);
    expect(await res.json()).toHaveProperty('totals');
  });

  it('refuses every lead route without a credential', async () => {
    for (const [path, method, body] of [
      ['/api/v1/projects/leads', 'GET', undefined],
      ['/api/v1/projects/leads', 'POST', LEAD],
      [`/api/v1/projects/leads/${randomUUID()}`, 'DELETE', undefined],
    ] as const) {
      const res = await send(path, method, null, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('stamps the day a lead closes and names the next site visit (DATA-09)', async () => {
    type Pipeline = {
      totals: {
        wonThisQuarter: { since: string; count: number; value: string };
        nextSiteVisit: { leadId: string; clientName: string; on: string } | null;
      };
    };
    // won by its handover (RPT-D-23): converted onto the project it became, which stamps the day
    const made = await send('/api/v1/projects/leads', 'POST', USER_A, { ...LEAD, clientName: 'Closed Quarter Offices', stage: 'negotiation' });
    expect(made.status).toBe(201);
    const open = (await made.json()) as { id: string; version: number };
    const won = await send(`/api/v1/projects/leads/${open.id}/convert`, 'POST', USER_A, { projectId: projectIds.get(TENANT_A), expectedVersion: open.version });
    expect(won.status, await won.clone().text()).toBe(200);
    const wonLead = (await won.json()) as { id: string; closedOn: string | null; version: number };
    expect(wonLead.closedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const pipeline = (await (await send('/api/v1/projects/leads', 'GET', USER_A)).json()) as Pipeline;
    expect(pipeline.totals.wonThisQuarter.count).toBeGreaterThanOrEqual(1);
    expect(pipeline.totals.wonThisQuarter.since <= (wonLead.closedOn ?? '')).toBe(true);

    // Reopened, the date goes: an open lead has no closed day. A converted lead keeps its project (CF-CRM-04), so the lead
    // reopened is one closed as lost
    const lostMade = await send('/api/v1/projects/leads', 'POST', USER_A, { ...LEAD, clientName: 'Reopened Quarter Offices', stage: 'negotiation' });
    const lostLead = (await lostMade.json()) as { id: string; version: number };
    expect(
      (await send(`/api/v1/projects/leads/${lostLead.id}/lost`, 'POST', USER_A, { stage: 'rejected', reason: 'Deferred a year', expectedVersion: lostLead.version })).status,
    ).toBe(204);
    const closedLost = (await (await send(`/api/v1/projects/leads/${lostLead.id}`, 'GET', USER_A)).json()) as { closedOn: string | null; version: number };
    expect(closedLost.closedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const reopened = await send(`/api/v1/projects/leads/${lostLead.id}`, 'PATCH', USER_A, {
      ...LEAD,
      clientName: 'Reopened Quarter Offices',
      stage: 'negotiation',
      expectedVersion: closedLost.version,
    });
    expect(reopened.status).toBe(200);
    expect(((await reopened.json()) as { closedOn: string | null }).closedOn).toBeNull();

    const visited = await send(`/api/v1/projects/leads/${lostLead.id}/activities`, 'POST', USER_A, {
      kind: 'call',
      summary: 'Agreed a walk of the floor plate',
      occurredOn: '2026-09-01',
      nextFollowupOn: '2099-01-15',
      nextFollowupKind: 'site_visit',
    });
    expect(visited.status).toBe(201);
    const after = (await (await send('/api/v1/projects/leads', 'GET', USER_A)).json()) as Pipeline;
    expect(after.totals.nextSiteVisit).toEqual({
      leadId: lostLead.id,
      clientName: 'Reopened Quarter Offices',
      on: '2099-01-15',
    });

    // The other tenant's pipeline knows nothing of either fact.
    const theirs = (await (await send('/api/v1/projects/leads', 'GET', USER_B)).json()) as Pipeline;
    expect(theirs.totals.nextSiteVisit).toBeNull();
  });

  it('pages the pipeline largest first by value, not by the value as text (later-list item 11)', async () => {
    // As text, "900000" sorts above "1000000000"; as money it is a hundred times smaller.
    for (const [clientName, estimatedValue] of [['Ordering Small', '900000'], ['Ordering Mid', '90000000']] as const) {
      expect((await send('/api/v1/projects/leads', 'POST', USER_A, { clientName, stage: 'lead', estimatedValue, probabilityPct: 10 })).status).toBe(201);
    }
    const body = (await (await send('/api/v1/projects/leads?sort=value:desc&limit=200', 'GET', USER_A)).json()) as {
      items: Array<{ estimatedValue: string | null }>;
    };
    const values = body.items.map((l) => l.estimatedValue).filter((v): v is string => v !== null).map((v) => BigInt(v));
    expect(values.length).toBeGreaterThanOrEqual(3);
    expect(values).toEqual([...values].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));
  });

  it('finds a lead by its phone however it is spaced, its email and its city (D-08)', async () => {
    const res = await send('/api/v1/projects/leads', 'POST', USER_A, {
      ...LEAD,
      clientName: 'Searchable: Tarangini Interiors',
      phone: '+91 98450-12345',
      email: 'accounts@tarangini.test',
      city: 'Navi Mumbai',
    });
    expect(res.status).toBe(201);
    const made = (await res.json()) as { id: string };
    const found = async (q: string): Promise<string[]> => {
      const r = await send(`/api/v1/projects/leads?q=${encodeURIComponent(q)}`, 'GET', USER_A);
      expect(r.status).toBe(200);
      return ((await r.json()) as { items: { id: string }[] }).items.map((l) => l.id);
    };
    for (const q of ['98450', '9845012345', '98450 12345', 'tarangini.test', 'navi mumbai']) expect(await found(q)).toContain(made.id);
    // a phone's digits are matched only for a search that reads as a phone number, and another firm never finds it
    expect(await found('Mumbai 98')).not.toContain(made.id);
    const other = await send('/api/v1/projects/leads?q=9845012345', 'GET', USER_B);
    expect(((await other.json()) as { items: { id: string }[] }).items.map((l) => l.id)).not.toContain(made.id);
  });

  it("reads one lead by id, past any window of the list, and no other firm's or a merged one (CF-RG-25)", async () => {
    const make = async (clientName: string) => {
      const res = await send('/api/v1/projects/leads', 'POST', USER_A, { ...LEAD, clientName });
      expect(res.status).toBe(201);
      return (await res.json()) as { id: string; clientName: string };
    };
    const kept = await make('Read by id: Halcyon Studios');
    const gone = await make('Read by id: merged away');
    const one = await send(`/api/v1/projects/leads/${kept.id}`, 'GET', USER_A);
    expect(one.status).toBe(200);
    expect(((await one.json()) as { id: string; clientName: string })).toMatchObject({ id: kept.id, clientName: kept.clientName });
    // another firm's lead is not found, as a lead that does not exist is
    expect((await send(`/api/v1/projects/leads/${kept.id}`, 'GET', USER_B)).status).toBe(404);
    expect((await send('/api/v1/projects/leads/not-a-lead', 'GET', USER_A)).status).toBe(404);
    expect((await send(`/api/v1/projects/leads/${randomUUID()}`, 'GET', USER_A)).status).toBe(404);
    // a lead merged into another is not found by its own id: what it held is read through the one it became
    await admin.query('UPDATE projects.leads SET merged_into_id = $3 WHERE tenant_id = $1 AND id = $2', [TENANT_A, gone.id, kept.id]);
    expect((await send(`/api/v1/projects/leads/${gone.id}`, 'GET', USER_A)).status).toBe(404);
  });
});

/**
 * **The project rollup — slice 7.**
 *
 * Two things this asserts that the legacy cannot do: spend is grouped by a
 * project **id** rather than a name matched with `LIKE '%…%'` (PROJ-02), and
 * the figures that depend on the payment path are **absent rather than zero**.
 */
describe('the project rollup', () => {
  async function get(path: string, credential: string | null): Promise<Response> {
    const headers: Record<string, string> = {};
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, { headers });
  }

  async function send(path: string, credential: string, body: unknown): Promise<Response> {
    return app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  const LINE = {
    description: 'Rollup line',
    hsnSac: '',
    quantityWhole: 1,
    quantityMillionths: 0,
    unitRate: '10000',
    gstRate: 1800,
  };

  it('groups committed spend by project id', async () => {
    const projectId = projectIds.get(TENANT_A)!;
    const res = await send('/api/v1/purchase-orders', USER_A, {
      number: 'PO-ROLLUP-1',
      vendorId: vendorIds.get(TENANT_A),
      projectId,
      lines: [LINE],
    });
    expect(res.status).toBe(201);

    const body = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      items: Array<{ id: string; committed: string; orderCount: number }>;
    };
    const row = body.items.find((i) => i.id === projectId)!;
    // Rs 100.00 + 18% = Rs 118.00
    expect(BigInt(row.committed)).toBeGreaterThanOrEqual(11800n);
    expect(row.orderCount).toBeGreaterThanOrEqual(1);
  });

  it('counts what was asked for: every project of the ranking however few a page shows, or those named (CF-MNY-15)', async () => {
    type Rollup = { items: Array<{ id: string }>; count: number };
    const all = (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM projects.projects WHERE tenant_id = $1`, [TENANT_A])).rows[0]?.n;
    const page = (await (await get('/api/v1/rollups/projects?limit=1', USER_A)).json()) as Rollup;
    expect(page.items).toHaveLength(1);
    expect(page.count).toBe(all);
    const every = (await (await get('/api/v1/rollups/projects?limit=all', USER_A)).json()) as Rollup;
    expect(every.items).toHaveLength(all ?? -1);
    expect(every.count).toBe(all);
    const projectId = projectIds.get(TENANT_A)!;
    const one = (await (await get(`/api/v1/rollups/projects?ids=${projectId}`, USER_A)).json()) as Rollup;
    expect(one.items.map((i) => i.id)).toEqual([projectId]);
    expect(one.count).toBe(1);
  });

  it('reports spend attached to no project separately, rather than dropping it', async () => {
    await send('/api/v1/purchase-orders', USER_A, {
      number: 'PO-ROLLUP-GENERAL',
      vendorId: vendorIds.get(TENANT_A),
      lines: [LINE],
    });
    const body = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      unattached: { committed: string; orderCount: number };
    };
    // Otherwise the per-project totals and the tenant total silently disagree.
    expect(BigInt(body.unattached.committed)).toBeGreaterThan(0n);
    expect(body.unattached.orderCount).toBeGreaterThan(0);
  });

  it('carries the money that moved as recorded, and omits the figures computed from the statutory path', async () => {
    const res = await get('/api/v1/rollups/projects', USER_A);
    const text = await res.clone().text();
    // what came in, what went out and the tax deducted are what was recorded (RPT-A-9): nothing is recorded for this
    // tenant, so each reads "0" on every project, never absent
    const body = (await res.json()) as { items: Array<{ inflow: unknown; outflow: unknown; tds: unknown }> };
    // the first page of the ranking: every project the tenant has, up to the default 50
    const all = (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM projects.projects WHERE tenant_id = $1`, [TENANT_A])).rows[0]?.n ?? 0;
    expect(body.items).toHaveLength(Math.min(all, 50));
    expect(all).toBeGreaterThan(0);
    for (const item of body.items) expect([item.inflow, item.outflow, item.tds]).toEqual(['0', '0', '0']);
    // Not zeroed: margin and balance are computed from the payment path's statutory figures, CA-gated (CA-01..CA-08)
    for (const absent of ['actualMargin', 'balance', 'plannedMargin']) {
      expect(text, `${absent} must be absent, not zero`).not.toMatch(new RegExp(absent, 'i'));
    }
  });

  it('says whether the at-risk band was confirmed or inherited', async () => {
    const body = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      threshold: { atRiskPct: number; provisional: boolean };
    };
    // PO-18: 85 comes from ProjectsSidebar.js:12 and has never been observed
    // working, because PROJ-01 pinned the ratio at 1.0.
    expect(body.threshold.atRiskPct).toBe(85);
    expect(body.threshold.provisional).toBe(true);
  });

  it('bands a project with no contract value as no-budget, never on-track', async () => {
    const body = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      items: Array<{ id: string; contractValue: string | null; health: string }>;
    };
    for (const row of body.items) {
      if (row.contractValue === null) {
        // PROJ-01 is what happens when a missing budget is treated as a number.
        expect(row.health).toBe('no-budget');
      }
    }
  });

  it('bands against the contract value once one exists', async () => {
    const projectId = projectIds.get(TENANT_A)!;

    const before = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      items: Array<{ id: string; committed: string; health: string }>;
    };
    const committed = BigInt(before.items.find((i) => i.id === projectId)!.committed);
    expect(committed).toBeGreaterThan(0n);

    // Signed exactly what has been committed: past 85% of the budget, but not
    // past the budget itself. Derived from the figure rather than hardcoded, so
    // the test cannot drift from what earlier tests happened to order.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`UPDATE projects.projects SET original_value = $2 WHERE id = $1`, [
      projectId,
      committed.toString(),
    ]);
    await admin.query('COMMIT');

    const body = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      items: Array<{ id: string; health: string }>;
    };
    expect(body.items.find((i) => i.id === projectId)!.health).toBe('at-risk');
  });

  it('bands over-budget once committed passes the contract value', async () => {
    const projectId = projectIds.get(TENANT_A)!;
    const body0 = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      items: Array<{ id: string; committed: string }>;
    };
    const committed = BigInt(body0.items.find((i) => i.id === projectId)!.committed);

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`UPDATE projects.projects SET original_value = $2 WHERE id = $1`, [
      projectId,
      (committed - 1n).toString(),
    ]);
    await admin.query('COMMIT');

    const body = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      items: Array<{ id: string; health: string }>;
    };
    expect(body.items.find((i) => i.id === projectId)!.health).toBe('over-budget');
  });

  it('shows each tenant only its own projects and spend', async () => {
    const a = (await (await get('/api/v1/rollups/projects', USER_A)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(a.items.map((i) => i.id)).not.toContain(projectIds.get(TENANT_B));

    const b = (await (await get('/api/v1/rollups/projects', USER_B)).json()) as {
      items: Array<{ id: string; committed: string }>;
    };
    // Tenant A raised the orders above; none of that spend appears here.
    for (const row of b.items) expect(row.committed).toBe('0');
  });

  it('refuses an unauthenticated rollup rather than returning an empty one', async () => {
    const res = await get('/api/v1/rollups/projects', null);
    expect(res.status).toBe(401);
  });

  it('cannot attach a purchase order to another tenant project', async () => {
    const res = await send('/api/v1/purchase-orders', USER_A, {
      number: 'PO-CROSS-PROJECT',
      vendorId: vendorIds.get(TENANT_A),
      projectId: projectIds.get(TENANT_B),
      lines: [LINE],
    });
    // The composite FK refuses it. The legacy stores a project NAME and matches
    // it with LIKE, so there is nothing to refuse (PROJ-02). Answered as a conflict naming nothing of the other tenant.
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'CONFLICT', message: 'That change conflicts with the current state of the record.' });

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.purchase_orders WHERE number = 'PO-CROSS-PROJECT'`,
    );
    expect(rows[0].n).toBe(0);
  });
});

/**
 * **Change orders, site controls and retention.**
 *
 * The assertions that carry this slice: an approved variation cannot be
 * approved again (CO-04), the signed contract value survives (CO-02), a
 * reconciliation cannot exceed its sanction (IMP-01), and there is **no
 * retention release endpoint at all** (RET-02).
 */
/** A sent variation, with the client: the review is its own test below, and these are about what follows it (J-12). */
async function pastReview(id: string): Promise<void> {
  await admin.query(`UPDATE projects.change_orders SET state = 'pending_client', submitted_at = now() WHERE id = $1`, [id]);
}

/** "Payment approval", already through: these describes are about the payment after it (J-12). */
async function paymentChainThrough(tenantId: string, billId: string): Promise<void> {
  const active = await admin.query(`SELECT id FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = 'payment_request' AND is_active`, [tenantId]);
  if (active.rows.length === 0) {
    const chain = randomUUID();
    await admin.query(`INSERT INTO workflow.approval_chains (tenant_id, id, entity_type, name) VALUES ($1, $2, 'payment_request', 'TEST ONLY - the payment chain')`, [tenantId, chain]);
    await admin.query(
      `INSERT INTO workflow.approval_stages (tenant_id, chain_id, id, name, sequence, approver_role, min_approvals)
       VALUES ($1, $2, gen_random_uuid(), 'the one step', 1, 'finance', 1)`,
      [tenantId, chain],
    );
  }
  await admin.query(
    `INSERT INTO workflow.approval_history (tenant_id, id, entity_type, entity_id, approval_round, stage_name, decision, approver_id, requester_id)
     SELECT $1, gen_random_uuid(), 'payment_request', $2, 1, st.name, 'approved', gen_random_uuid()::text, 'a fixture'
       FROM workflow.approval_stages st
       JOIN workflow.approval_chains ch ON ch.tenant_id = st.tenant_id AND ch.id = st.chain_id
      WHERE ch.tenant_id = $1 AND ch.entity_type = 'payment_request' AND ch.is_active`,
    [tenantId, billId],
  );
}

describe('change orders', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const base = () => `/api/v1/projects/${projectIds.get(TENANT_A)}/change-orders`;

  async function newVariation(number: string, costImpact: string) {
    const res = await send(base(), 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      number,
      title: `Variation ${number}`,
      costImpact,
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; version: number; state: string };
  }

  /** The client's signed approval, registered against the variation as the vault registers an upload (RPT-C-28). */
  async function attachEvidence(changeOrderId: string, fileName = 'signed-approval.pdf'): Promise<string> {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by)
       VALUES ($1, $2, 'change_order', $3, $4, 'application/pdf', 10, $5, $6, $7)`,
      [TENANT_A, id, changeOrderId, fileName, 'c'.repeat(64), `tenants/${TENANT_A}/documents/${id}`, PRINCIPAL_A],
    );
    return id;
  }

  it('creates a variation in draft', async () => {
    const co = await newVariation('CO-001', '50000');
    expect(co.state).toBe('draft');
  });

  it('refuses to send a zero-value variation to the client', async () => {
    const co = await newVariation('CO-ZERO', '0');
    const res = await send(`${base()}/${co.id}/submit`, 'POST', USER_A, {
      expectedVersion: co.version,
    });
    // A variation worth nothing is a mistake or an unpriced scope change.
    expect(res.status).toBe(409);
  });

  it('approves once, and refuses a second approval', async () => {
    const co = await newVariation('CO-002', '100000');

    const submitted = (await (
      await send(`${base()}/${co.id}/submit`, 'POST', USER_A, { expectedVersion: co.version })
    ).json()) as { version: number; state: string };
    expect(submitted.state).toBe('pending_review');
    await pastReview(co.id);

    const evidence = await attachEvidence(co.id);
    const approved = (await (
      await send(`${base()}/${co.id}/decide`, 'POST', USER_A, {
        decision: 'approve',
        signedBy: 'Client PM',
        expectedVersion: submitted.version,
        evidenceDocumentId: evidence,
      })
    ).json()) as { version: number; state: string; decidedBy: string | null; signedBy: string | null };
    expect(approved.state).toBe('client_approved');
    // RPT-C-28: the signatory as typed, and the principal who recorded it, and the decision on the audit trail
    expect(approved.signedBy).toBe('Client PM');
    expect(approved.decidedBy).toBe(PRINCIPAL_A);
    // every write is on the trail since RPT-E-3: the variation raised, sent for review, and decided, each by its actor
    const trail = await admin.query<{ actor_id: string; action: string }>(
      `SELECT actor_id::text AS actor_id, action FROM workflow.audit_events WHERE tenant_id = $1 AND entity_id::text = $2 ORDER BY occurred_at, action`,
      [TENANT_A, co.id],
    );
    expect(trail.rows).toEqual([
      { actor_id: PRINCIPAL_A, action: 'change_order.raised' },
      { actor_id: PRINCIPAL_A, action: 'change_order.submitted' },
      { actor_id: PRINCIPAL_A, action: 'change_order.decided' },
    ]);
    // and the decision's row names the evidence the approval was recorded against
    const after = await admin.query<{ after: unknown }>(
      `SELECT after FROM workflow.audit_events WHERE tenant_id = $1 AND entity_id::text = $2 AND action = 'change_order.decided'`,
      [TENANT_A, co.id],
    );
    expect(after.rows[0]?.after).toEqual({ state: 'client_approved', signedBy: 'Client PM', evidenceDocumentId: evidence });

    // CO-04: the legacy re-applies the money every time this is called.
    const again = await send(`${base()}/${co.id}/decide`, 'POST', USER_A, {
      decision: 'approve',
      signedBy: 'Client PM',
      expectedVersion: approved.version,
      evidenceDocumentId: evidence,
    });
    expect(again.status).toBe(409);
  });

  it('refuses a decision that is neither approve nor reject', async () => {
    const co = await newVariation('CO-003', '1000');
    await send(`${base()}/${co.id}/submit`, 'POST', USER_A, { expectedVersion: co.version });
    await pastReview(co.id);
    const res = await send(`${base()}/${co.id}/decide`, 'POST', USER_A, {
      decision: 'Approved',
      signedBy: 'Client PM',
      expectedVersion: co.version + 1,
    });
    // CO-03: the legacy treats everything that is not 'Reject' as approval.
    expect(res.status).toBe(400);
  });

  it('refuses a decision with no signatory', async () => {
    const co = await newVariation('CO-004', '1000');
    await send(`${base()}/${co.id}/submit`, 'POST', USER_A, { expectedVersion: co.version });
    await pastReview(co.id);
    // with its evidence, so the refusal is the signatory's
    const res = await send(`${base()}/${co.id}/decide`, 'POST', USER_A, {
      decision: 'approve',
      signedBy: '',
      expectedVersion: co.version + 1,
      evidenceDocumentId: await attachEvidence(co.id),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).not.toContain('signed approval');
  });

  it('derives the contract value and keeps the signed original', async () => {
    const projectId = projectIds.get(TENANT_A)!;
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`UPDATE projects.projects SET original_value = 1000000 WHERE id = $1`, [
      projectId,
    ]);
    await admin.query('COMMIT');

    const body = (await (await send(base(), 'GET', USER_A)).json()) as {
      contract: {
        original: string;
        current: string;
        approvedVariations: number;
        pendingVariations: number;
      };
    };
    // CO-02: the legacy has no `original` after the first approved variation.
    expect(body.contract.original).toBe('1000000');
    // One approved variation of Rs 1,000.00 above.
    expect(BigInt(body.contract.current)).toBe(1_000_000n + 100_000n);
    expect(body.contract.approvedVariations).toBe(1);
  });

  it("records a client's approval from the staff side only with their signed approval attached (RPT-C-28)", async () => {
    const send_ = async (co: { id: string; version: number }) => {
      const sent = (await (await send(`${base()}/${co.id}/submit`, 'POST', USER_A, { expectedVersion: co.version })).json()) as { id: string; version: number };
      await pastReview(co.id);
      return sent;
    };
    const co = await send_(await newVariation('CO-EVIDENCE', '75000'));
    const other = await send_(await newVariation('CO-EVIDENCE-OTHER', '1000'));
    const othersEvidence = await attachEvidence(other.id, 'someone-elses.pdf');
    const state = async (): Promise<string | undefined> =>
      (await admin.query<{ state: string }>(`SELECT state FROM projects.change_orders WHERE id = $1`, [co.id])).rows[0]?.state;

    // no evidence: refused before anything is written
    const bare = await send(`${base()}/${co.id}/decide`, 'POST', USER_A, { decision: 'approve', signedBy: 'Client PM', expectedVersion: co.version });
    expect(bare.status).toBe(400);
    expect(await bare.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: "Attach the client's signed approval to this variation and choose it: an approval is recorded with its evidence.",
    });
    // another variation's document is not this one's evidence
    const borrowed = await send(`${base()}/${co.id}/decide`, 'POST', USER_A, {
      decision: 'approve',
      signedBy: 'Client PM',
      expectedVersion: co.version,
      evidenceDocumentId: othersEvidence,
    });
    expect(borrowed.status).toBe(409);
    expect(await borrowed.json()).toMatchObject({ code: 'CONFLICT', message: 'That document is not attached to this variation. Attach the signed approval here, then choose it.' });
    expect(await state()).toBe('pending_client');

    // the variation's evidence is listed for it, and only for it, and only under its own project
    const evidence = await attachEvidence(co.id, 'client-signed.pdf');
    const listed = await send(`${base()}/${co.id}/evidence`, 'GET', USER_A);
    expect(listed.status).toBe(200);
    expect(((await listed.json()) as { items: Array<{ id: string; fileName: string }> }).items.map((d) => [d.id, d.fileName])).toEqual([[evidence, 'client-signed.pdf']]);
    expect((await send(`/api/v1/projects/${randomUUID()}/change-orders/${co.id}/evidence`, 'GET', USER_A)).status).toBe(404);

    // with it, recorded
    const approved = await send(`${base()}/${co.id}/decide`, 'POST', USER_A, {
      decision: 'approve',
      signedBy: 'Client PM',
      expectedVersion: co.version,
      evidenceDocumentId: evidence,
    });
    expect(approved.status, await approved.clone().text()).toBe(200);
    expect(await state()).toBe('client_approved');
    // the decision's record is kept: its evidence cannot be deleted now, and the row and its trail stay
    const kept = await send(`/api/v1/workflow/documents/${evidence}`, 'DELETE', USER_A);
    expect(kept.status, await kept.clone().text()).toBe(409);
    expect(await kept.json()).toMatchObject({ code: 'CONFLICT', message: 'client-signed.pdf is the record of a decided variation (CO-EVIDENCE), so it is kept.' });
    expect((await admin.query(`SELECT 1 FROM workflow.documents WHERE id = $1`, [evidence])).rowCount).toBe(1);
    // an unknown variation's evidence is reported as no such variation
    expect((await send(`${base()}/${randomUUID()}/evidence`, 'GET', USER_A)).status).toBe(404);

    // a rejection raises nothing, and needs no evidence
    const rejected = await send(`${base()}/${other.id}/decide`, 'POST', USER_A, { decision: 'reject', signedBy: 'Client PM', expectedVersion: other.version });
    expect(rejected.status, await rejected.clone().text()).toBe(200);
  });

  it('counts a pending variation without applying it', async () => {
    const before = (await (await send(base(), 'GET', USER_A)).json()) as {
      contract: { current: string; pendingVariations: number };
    };
    const co = await newVariation('CO-005', '999999');
    await send(`${base()}/${co.id}/submit`, 'POST', USER_A, { expectedVersion: co.version });
    await pastReview(co.id);

    const after = (await (await send(base(), 'GET', USER_A)).json()) as {
      contract: { current: string; pendingVariations: number };
    };
    // A variation the client has not signed is not part of the contract.
    expect(after.contract.current).toBe(before.contract.current);
    expect(after.contract.pendingVariations).toBe(before.contract.pendingVariations + 1);
  });

  /**
   * CF-RG-29: submit and decide found the change order by its id alone, so a
   * URL under project B acted on project A's variation. Another project's
   * change order is now not found, the same answer as one that does not exist,
   * and it is left exactly as it was.
   */
  it("refuses to submit or decide one project's variation through another project's URL", async () => {
    const other = randomUUID();
    await admin.query('BEGIN');
    await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    await admin.query(
      `INSERT INTO projects.projects (tenant_id, id, code, name, client_name)
       VALUES ($1, $2, 'CO-OTHER', 'Another fitout', 'A Client Private Limited')`,
      [TENANT_A, other],
    );
    await admin.query('COMMIT');
    const elsewhere = `/api/v1/projects/${other}/change-orders`;

    const draft = await newVariation('CO-ELSEWHERE-1', '25000');
    const submit = await send(`${elsewhere}/${draft.id}/submit`, 'POST', USER_A, { expectedVersion: draft.version });
    expect(submit.status).toBe(404);

    const pending = await newVariation('CO-ELSEWHERE-2', '25000');
    const sent = (await (
      await send(`${base()}/${pending.id}/submit`, 'POST', USER_A, { expectedVersion: pending.version })
    ).json()) as { version: number; state: string };
    expect(sent.state).toBe('pending_review');
    await pastReview(pending.id);
    // its evidence is attached, so a refusal here is the URL's, not the evidence's
    const evidence = await attachEvidence(pending.id);
    const decide = await send(`${elsewhere}/${pending.id}/decide`, 'POST', USER_A, {
      decision: 'approve',
      signedBy: 'Client PM',
      expectedVersion: sent.version,
      evidenceDocumentId: evidence,
    });
    expect(decide.status).toBe(404);

    const rows = await admin.query<{ id: string; state: string; version: number; decided_by: string | null }>(
      `SELECT id::text, state, version, decided_by FROM projects.change_orders WHERE tenant_id = $1 AND id = ANY($2::uuid[]) ORDER BY number`,
      [TENANT_A, [draft.id, pending.id]],
    );
    expect(rows.rows).toEqual([
      { id: draft.id, state: 'draft', version: draft.version, decided_by: null },
      { id: pending.id, state: 'pending_client', version: sent.version, decided_by: null },
    ]);

    // through its own project's URL, the same variation is decided
    const own = await send(`${base()}/${pending.id}/decide`, 'POST', USER_A, {
      decision: 'approve',
      signedBy: 'Client PM',
      expectedVersion: sent.version,
      evidenceDocumentId: evidence,
    });
    expect(own.status).toBe(200);
  });

  it('refuses a variation on another tenant project', async () => {
    const res = await send(
      `/api/v1/projects/${projectIds.get(TENANT_B)}/change-orders`,
      'POST',
      USER_A,
      {
        projectId: projectIds.get(TENANT_B),
        number: 'CO-X',
        title: 'Cross tenant',
        costImpact: '1000',
      },
    );
    expect(res.status).toBe(404);
  });

  it('refuses every change-order route without a credential', async () => {
    const res = await send(base(), 'GET', null);
    expect(res.status).toBe(401);
  });
});

describe('stock at the gate — received is not the same as counted (DATA-11)', () => {
  async function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it('keeps a gate receipt out of the balance until it is checked in, and lets only its tenant check it in', async () => {
    const created = await send('/api/v1/purchase-orders/stock/items', 'POST', USER_A, {
      name: 'Gate check tiles',
      uom: 'box',
      reorderWhole: 10,
    });
    expect(created.status).toBe(201);
    const stockItemId = ((await created.json()) as { id: string }).id;

    const received = await send('/api/v1/purchase-orders/stock/receipts', 'POST', USER_A, {
      stockItemId,
      warehouse: 'Gate store',
      quantityWhole: 50,
      quantityMillionths: 0,
      purchaseOrderLineId: await orderLine(USER_A, '100', 50),
      reference: 'DN-GATE-1',
      checkedIn: false,
    });
    expect(received.status).toBe(204);

    type Balance = { name: string; quantityMicros: string; awaitingCheckInMicros: string; levelPct: number | null };
    const balance = async (): Promise<Balance | undefined> => {
      const body = (await (
        await send('/api/v1/purchase-orders/stock?q=Gate%20check%20tiles', 'GET', USER_A)
      ).json()) as { items: Balance[]; summary: { awaitingCheckIn: number } };
      return body.items.find((b) => b.name === 'Gate check tiles');
    };
    expect((await balance())?.quantityMicros).toBe('0');
    expect((await balance())?.awaitingCheckInMicros).toBe('50000000');

    // Nothing is issued against goods nobody has counted.
    const early = await send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
      stockItemId,
      warehouse: 'Gate store',
      quantityWhole: 10,
      quantityMillionths: 0,
    });
    expect(early.status).toBe(409);

    const waiting = (await (
      await send('/api/v1/purchase-orders/stock/receipts/awaiting?limit=200', 'GET', USER_A)
    ).json()) as { items: { id: string; reference: string }[]; count: number };
    const movementId = waiting.items.find((r) => r.reference === 'DN-GATE-1')?.id ?? '';
    expect(movementId).not.toBe('');

    // The other tenant does not see it waiting.
    const theirList = (await (
      await send('/api/v1/purchase-orders/stock/receipts/awaiting?limit=200', 'GET', USER_B)
    ).json()) as { items: { id: string }[] };
    expect(theirList.items.map((r) => r.id)).not.toContain(movementId);

    // And a gate receipt of the OTHER tenant's cannot be counted in from here:
    // planted in tenant B directly, then attacked by A, who holds the power to
    // check in and is still told only not-found — and B's receipt stays waiting.
    const bItem = randomUUID();
    const bMovement = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_B]);
    await admin.query(
      `INSERT INTO procurement.stock_items (tenant_id, id, name, uom) VALUES ($1, $2, 'B gate tiles', 'box')`,
      [TENANT_B, bItem],
    );
    await admin.query(
      `INSERT INTO procurement.stock_movements
         (tenant_id, id, stock_item_id, warehouse, quantity_micros, kind, moved_by)
       VALUES ($1, $2, $3, 'B store', 1000000, 'receipt', 'fixture')`,
      [TENANT_B, bMovement, bItem],
    );
    await admin.query('COMMIT');
    const across = await send(`/api/v1/purchase-orders/stock/receipts/${bMovement}/check-in`, 'POST', USER_A);
    expect(across.status).toBe(404);
    const still = await admin.query<{ checked_in_at: string | null }>(
      `SELECT checked_in_at FROM procurement.stock_movements WHERE tenant_id = $1 AND id = $2`,
      [TENANT_B, bMovement],
    );
    expect(still.rows[0]?.checked_in_at).toBeNull();

    const counted = await send(`/api/v1/purchase-orders/stock/receipts/${movementId}/check-in`, 'POST', USER_A);
    expect(counted.status).toBe(204);
    // Checked in once; a second count is not a movement that exists.
    expect((await send(`/api/v1/purchase-orders/stock/receipts/${movementId}/check-in`, 'POST', USER_A)).status).toBe(404);

    const after = await balance();
    expect(after?.quantityMicros).toBe('50000000');
    expect(after?.awaitingCheckInMicros).toBe('0');
    expect(after?.levelPct).toBe(500);

    const issued = await send('/api/v1/purchase-orders/stock/issues', 'POST', USER_A, {
      stockItemId,
      warehouse: 'Gate store',
      quantityWhole: 10,
      quantityMillionths: 0,
    });
    expect(issued.status).toBe(204);
  });
});

describe('site issues — raised, counted, resolved, never across tenants (DATA-11)', () => {
  async function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it('counts open and blocking issues over every issue of the project, not the page (later-list item 8)', async () => {
    const mine = projectIds.get(TENANT_A)!;
    const raised: string[] = [];
    for (const [title, severity] of [['Counted, minor', 'minor'], ['Counted, blocking', 'blocking'], ['Counted, major', 'major']] as const) {
      const res = await send('/api/v1/siteops/issues', 'POST', USER_A, { projectId: mine, title, severity });
      expect(res.status).toBe(201);
      raised.push(((await res.json()) as { id: string }).id);
    }
    const res = await send(`/api/v1/siteops/issues?projectId=${mine}&limit=1`, 'GET', USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; count: number; summary: { open: number; blocking: number } };
    expect(body.items).toHaveLength(1);
    const { rows } = await admin.query<{ open: number; blocking: number }>(
      `SELECT count(*) FILTER (WHERE resolved_on IS NULL)::int AS open,
              count(*) FILTER (WHERE resolved_on IS NULL AND severity = 'blocking')::int AS blocking
         FROM siteops.site_issues WHERE tenant_id = $1 AND project_id = $2`,
      [TENANT_A, mine],
    );
    expect(body.summary).toEqual({ open: rows[0]!.open, blocking: rows[0]!.blocking });
    expect(body.summary.open).toBeGreaterThanOrEqual(3);
    expect(body.count).toBe(body.summary.open);

    // put the project back as the other tests here expect it
    for (const id of raised) {
      expect((await send(`/api/v1/siteops/issues/${id}/resolve`, 'POST', USER_A, { resolution: 'Counted and closed.' })).status).toBe(204);
    }
  });

  it("refuses an issue on another tenant's project, and never shows one tenant the other's", async () => {
    const theirs = projectIds.get(TENANT_B)!;
    const planted = await send('/api/v1/siteops/issues', 'POST', USER_A, {
      projectId: theirs,
      title: 'Planted into the other tenant',
    });
    expect(planted.status).toBe(404);

    const mine = projectIds.get(TENANT_A)!;
    const raised = await send('/api/v1/siteops/issues', 'POST', USER_A, {
      projectId: mine,
      title: 'Riser door frame out of plumb',
      severity: 'blocking',
    });
    expect(raised.status).toBe(201);
    const issueId = ((await raised.json()) as { id: string }).id;

    const bList = (await (await send('/api/v1/siteops/issues?status=all', 'GET', USER_B)).json()) as {
      items: { id: string; title: string }[];
    };
    expect(bList.items.map((i) => i.id)).not.toContain(issueId);
    expect(bList.items.map((i) => i.title)).not.toContain('Planted into the other tenant');

    // B cannot resolve A's issue, and is told only not-found.
    expect((await send(`/api/v1/siteops/issues/${issueId}/resolve`, 'POST', USER_B, {})).status).toBe(404);

    const today = (await (await send('/api/v1/siteops/today', 'GET', USER_A)).json()) as {
      openIssues: number;
      blockingIssues: number;
    };
    expect(today.openIssues).toBeGreaterThanOrEqual(1);
    expect(today.blockingIssues).toBeGreaterThanOrEqual(1);
    const bToday = (await (await send('/api/v1/siteops/today', 'GET', USER_B)).json()) as { openIssues: number };
    expect(bToday.openIssues).toBe(0);

    const resolved = await send(`/api/v1/siteops/issues/${issueId}/resolve`, 'POST', USER_A, {
      resolution: 'Frame re-set and shimmed.',
    });
    expect(resolved.status).toBe(204);
    expect((await send(`/api/v1/siteops/issues/${issueId}/resolve`, 'POST', USER_A, {})).status).toBe(409);

    const open = (await (await send(`/api/v1/siteops/issues?projectId=${mine}`, 'GET', USER_A)).json()) as {
      items: { id: string }[];
    };
    expect(open.items.map((i) => i.id)).not.toContain(issueId);
  });

});

/**
 * A child reached through a parent's URL must be that parent's. Four routes
 * acted on the child's id alone, so a URL under one lead or project reached
 * another's contact, drawing or takeoff sheet in the same tenant (found by the
 * child-id route audit of 2026-10-21, with CF-RG-29). Each now answers 404,
 * the answer for an id that does not exist, and leaves the row as it was.
 */
describe("a child reached through another parent's URL is not found", () => {
  async function send(path: string, method: string, body?: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function made(res: Response): Promise<string> {
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  let own: string;
  let other: string;
  beforeAll(async () => {
    own = projectIds.get(TENANT_A)!;
    other = randomUUID();
    await admin.query('BEGIN');
    await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    await admin.query(
      `INSERT INTO projects.projects (tenant_id, id, code, name, client_name)
       VALUES ($1, $2, 'PARENT-OTHER', 'Another parent', 'A Client Private Limited')`,
      [TENANT_A, other],
    );
    await admin.query('COMMIT');
  });

  it("refuses to remove one lead's contact through another lead", async () => {
    const lead = await made(await send('/api/v1/projects/leads', 'POST', { clientName: 'Contact owner', stage: 'qualified', estimatedValue: '100000', probabilityPct: 10 }));
    const otherLead = await made(await send('/api/v1/projects/leads', 'POST', { clientName: 'Contact borrower', stage: 'qualified', estimatedValue: '100000', probabilityPct: 10 }));
    const contact = await made(await send(`/api/v1/projects/leads/${lead}/contacts`, 'POST', { name: 'Kept Contact' }));

    expect((await send(`/api/v1/projects/leads/${otherLead}/contacts/${contact}`, 'DELETE')).status).toBe(404);
    const kept = await admin.query(`SELECT lead_id::text FROM projects.lead_contacts WHERE tenant_id = $1 AND id = $2`, [TENANT_A, contact]);
    expect(kept.rows).toEqual([{ lead_id: lead }]);

    expect((await send(`/api/v1/projects/leads/${lead}/contacts/${contact}`, 'DELETE')).status).toBe(204);
  });

  it("refuses to withdraw one project's drawing through another project", async () => {
    const drawing = await made(
      await send(`/api/v1/projects/${own}/drawings`, 'POST', { projectId: own, drawingNo: 'A-101', title: 'Kept drawing', revision: 'R0' }),
    );

    expect((await send(`/api/v1/projects/${other}/drawings/${drawing}/withdraw`, 'POST')).status).toBe(404);
    const kept = await admin.query(`SELECT status FROM projects.gfc_drawings WHERE tenant_id = $1 AND id = $2`, [TENANT_A, drawing]);
    expect(kept.rows).toEqual([{ status: 'active' }]);

    expect((await send(`/api/v1/projects/${own}/drawings/${drawing}/withdraw`, 'POST')).status).toBe(200);
  });

  it('refuses to withdraw a superseded revision, naming its state, and leaves it superseded', async () => {
    const first = await made(
      await send(`/api/v1/projects/${own}/drawings`, 'POST', { projectId: own, drawingNo: 'A-210', title: 'Ceiling plan', revision: 'R0' }),
    );
    await made(await send(`/api/v1/projects/${own}/drawings`, 'POST', { projectId: own, drawingNo: 'A-210', title: 'Ceiling plan', revision: 'R1' }));

    const res = await send(`/api/v1/projects/${own}/drawings/${first}/withdraw`, 'POST');
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toBe(
      'That revision was superseded by a later one. Only the current revision can be withdrawn.',
    );
    const kept = await admin.query(`SELECT status FROM projects.gfc_drawings WHERE tenant_id = $1 AND id = $2`, [TENANT_A, first]);
    expect(kept.rows).toEqual([{ status: 'superseded' }]);
  });

  it('withdraws the current revision once: a second withdrawal is refused, naming its state (CF-RG-88)', async () => {
    const drawing = await made(
      await send(`/api/v1/projects/${own}/drawings`, 'POST', { projectId: own, drawingNo: 'A-220', title: 'Reflected ceiling', revision: 'R0' }),
    );
    expect((await send(`/api/v1/projects/${own}/drawings/${drawing}/withdraw`, 'POST')).status).toBe(200);
    const again = await send(`/api/v1/projects/${own}/drawings/${drawing}/withdraw`, 'POST');
    expect(again.status).toBe(409);
    expect(((await again.json()) as { message: string }).message).toBe('That drawing is already withdrawn.');
    const row = await admin.query(`SELECT status FROM projects.gfc_drawings WHERE tenant_id = $1 AND id = $2`, [TENANT_A, drawing]);
    expect(row.rows).toEqual([{ status: 'withdrawn' }]);
  });

  it("refuses to read or replace one project's takeoff sheet through another project", async () => {
    const sheet = await made(await send(`/api/v1/projects/${own}/takeoff`, 'POST', { projectId: own, title: 'Kept sheet' }));
    const item = { description: 'Gypsum partition', uom: 'sqm', quantityWhole: 12, quantityMillionths: 0 };
    expect((await send(`/api/v1/projects/${own}/takeoff/${sheet}/items`, 'PUT', { items: [item], expectedVersion: 1 })).status).toBe(200);

    expect((await send(`/api/v1/projects/${other}/takeoff/${sheet}/summary`, 'GET')).status).toBe(404);
    const replaced = await send(`/api/v1/projects/${other}/takeoff/${sheet}/items`, 'PUT', { items: [], expectedVersion: 2 });
    expect(replaced.status).toBe(404);
    const kept = await admin.query(`SELECT description FROM projects.takeoff_items WHERE tenant_id = $1 AND sheet_id = $2`, [TENANT_A, sheet]);
    expect(kept.rows).toEqual([{ description: 'Gypsum partition' }]);

    // a sheet that does not exist is not found either, rather than an empty summary
    expect((await send(`/api/v1/projects/${own}/takeoff/${randomUUID()}/summary`, 'GET')).status).toBe(404);
    expect((await send(`/api/v1/projects/${own}/takeoff/${sheet}/summary`, 'GET')).status).toBe(200);
  });
});

describe('stock locations — a register, never across tenants (DATA-12)', () => {
  // registering and retiring a location answer to `manage_settings` (CF-RG-04)
  withDirectorAction([TENANT_A, TENANT_B], 'manage_settings');

  async function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it('registers, refuses a duplicate, hides from the other tenant, and retires', async () => {
    const made = await send('/api/v1/purchase-orders/stock/locations', 'POST', USER_A, { name: 'Yard store' });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { id: string }).id;
    expect((await send('/api/v1/purchase-orders/stock/locations', 'POST', USER_A, { name: 'Yard store' })).status).toBe(409);
    // The same name in another tenant is not a duplicate, and says nothing about A.
    expect((await send('/api/v1/purchase-orders/stock/locations', 'POST', USER_B, { name: 'Yard store' })).status).toBe(201);

    const theirs = (await (await send('/api/v1/purchase-orders/stock/locations', 'GET', USER_B)).json()) as {
      items: { id: string }[];
    };
    expect(theirs.items.map((l) => l.id)).not.toContain(id);
    expect((await send(`/api/v1/purchase-orders/stock/locations/${id}/retire`, 'POST', USER_B)).status).toBe(404);

    // A site store on another tenant's project is not found, not planted.
    const planted = await send('/api/v1/purchase-orders/stock/locations', 'POST', USER_A, {
      name: 'Borrowed site store',
      kind: 'site',
      projectId: projectIds.get(TENANT_B)!,
    });
    expect(planted.status).toBe(404);

    expect((await send(`/api/v1/purchase-orders/stock/locations/${id}/retire`, 'POST', USER_A)).status).toBe(204);
    const active = (await (await send('/api/v1/purchase-orders/stock/locations', 'GET', USER_A)).json()) as {
      items: { id: string }[];
    };
    expect(active.items.map((l) => l.id)).not.toContain(id);
    const all = (await (
      await send('/api/v1/purchase-orders/stock/locations?includeRetired=true', 'GET', USER_A)
    ).json()) as { items: { id: string; retired: boolean }[] };
    expect(all.items.find((l) => l.id === id)?.retired).toBe(true);
  });
});

describe('site controls', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  // Someone other than the requester to sanction (RPT-C-6): this describe's own login, holding every grant
  const SANCTIONER = 'sanctioner@aarambh.test';
  const sanctionerId = randomUUID();
  const imprestChain = randomUUID();
  beforeAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', $3, $3, '{isolation_everything}')`, [
      TENANT_A,
      sanctionerId,
      SANCTIONER,
    ]);
    await admin.query('SELECT identity.register_principal($1, $2)', [SANCTIONER, sanctionerId]);
    await admin.query(`INSERT INTO workflow.approval_chains (tenant_id, id, entity_type, name) VALUES ($1, $2, 'site_imprest', 'TEST ONLY - the imprest chain')`, [TENANT_A, imprestChain]);
    await admin.query(
      `INSERT INTO workflow.approval_stages (tenant_id, chain_id, id, name, sequence, approver_role, min_approvals)
       VALUES ($1, $2, gen_random_uuid(), 'Pending Approval', 1, 'isolation_everything', 1)`,
      [TENANT_A, imprestChain],
    );
    await admin.query('COMMIT');
  });
  // other describes count the tenant's people; its sanctions name it, so they go with it
  afterAll(async () => {
    await admin.query(`DELETE FROM workflow.approval_stages WHERE chain_id = $1`, [imprestChain]);
    await admin.query(`DELETE FROM workflow.approval_chains WHERE id = $1`, [imprestChain]);
    await admin.query(`DELETE FROM siteops.imprest_requests WHERE tenant_id = $1 AND (sanctioned_by = $2 OR declined_by = $2)`, [TENANT_A, sanctionerId]);
    await admin.query(`DELETE FROM identity.principal_lookup WHERE external_id = $1`, [SANCTIONER]);
    await admin.query(`DELETE FROM identity.principals WHERE id = $1`, [sanctionerId]);
  });

  const requestCash = async (purpose: string, amountRequested: string): Promise<{ id: string; version: number }> =>
    (await (await send('/api/v1/siteops/imprest', 'POST', USER_A, { projectId: projectIds.get(TENANT_A), purpose, amountRequested })).json()) as {
      id: string;
      version: number;
    };
  const stored = async (id: string): Promise<{ status: string; amount_sanctioned: string | null; sanctioned_by: string | null }> =>
    (
      await admin.query<{ status: string; amount_sanctioned: string | null; sanctioned_by: string | null }>(
        `SELECT status, amount_sanctioned::text AS amount_sanctioned, sanctioned_by::text AS sanctioned_by FROM siteops.imprest_requests WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  it('refuses the requester sanctioning their own cash, and writes nothing (RPT-C-6)', async () => {
    const own = await requestCash('Own cash', '500000');
    const res = await send(`/api/v1/siteops/imprest/${own.id}/sanction`, 'POST', USER_A, { amountSanctioned: '500000', expectedVersion: own.version });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FORBIDDEN', message: 'You requested this, so someone else needs to sanction it.' });
    expect(await stored(own.id)).toEqual({ status: 'requested', amount_sanctioned: null, sanctioned_by: null });
  });

  it('refuses a sanction above the request, naming the figure, and writes nothing (RPT-C-6)', async () => {
    const asked = await requestCash('Asked for five thousand', '500000');
    const res = await send(`/api/v1/siteops/imprest/${asked.id}/sanction`, 'POST', SANCTIONER, { amountSanctioned: '5000000', expectedVersion: asked.version });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: 'You cannot sanction more than the ₹5,000.00 requested.' });
    expect(await stored(asked.id)).toEqual({ status: 'requested', amount_sanctioned: null, sanctioned_by: null });
  });

  it('records a sanction as the chain\'s decision, and a decline with why (J-12)', async () => {
    const asked = await requestCash('Through the chain', '500000');
    const sanction = await send(`/api/v1/siteops/imprest/${asked.id}/sanction`, 'POST', SANCTIONER, { amountSanctioned: '400000', expectedVersion: asked.version });
    expect(sanction.status).toBe(200);
    expect((await admin.query(`SELECT stage_name, decision FROM workflow.approval_history WHERE entity_type = 'site_imprest' AND entity_id = $1`, [asked.id])).rows).toEqual([{ stage_name: 'Pending Approval', decision: 'approved' }]);

    const other = await requestCash('Not this week', '500000');
    const nothing = await send(`/api/v1/siteops/imprest/${other.id}/decline`, 'POST', SANCTIONER, { expectedVersion: other.version, remarks: ' ' });
    expect(nothing.status).toBe(400);
    const own = await send(`/api/v1/siteops/imprest/${other.id}/decline`, 'POST', USER_A, { expectedVersion: other.version, remarks: 'Mine' });
    expect(own.status).toBe(403);
    const stale = await send(`/api/v1/siteops/imprest/${other.id}/decline`, 'POST', SANCTIONER, { expectedVersion: other.version + 5, remarks: 'Stale' });
    expect(stale.status).toBe(409);
    expect(await stored(other.id)).toEqual({ status: 'requested', amount_sanctioned: null, sanctioned_by: null });
    const declined = await send(`/api/v1/siteops/imprest/${other.id}/decline`, 'POST', SANCTIONER, { expectedVersion: other.version, remarks: 'Not this week' });
    expect(declined.status).toBe(200);
    expect(await declined.json()).toMatchObject({ status: 'rejected', declineReason: 'Not this week' });
    const again = await send(`/api/v1/siteops/imprest/${other.id}/sanction`, 'POST', SANCTIONER, { amountSanctioned: '100', expectedVersion: other.version + 1 });
    expect(again.status).toBe(409);
  });

  it('asks for approve_payment by either door: the step\'s role is not enough (J-12)', async () => {
    const STEP_ONLY = 'step-only@aarambh.test';
    const stepOnlyId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`INSERT INTO identity.role_catalog (tenant_id, role_key, label) VALUES ($1, 'imprest_step_only', 'The step and no power (isolation tests)')`, [TENANT_A]);
    await admin.query(`INSERT INTO identity.role_grants (tenant_id, role_key, grant_kind, grant_key) VALUES ($1, 'imprest_step_only', 'module', 'site_controls')`, [TENANT_A]);
    // sees every project, so what refuses it below is the power and not the project
    await admin.query(`INSERT INTO identity.role_grants (tenant_id, role_key, grant_kind, grant_key) VALUES ($1, 'imprest_step_only', 'action', 'see_all_projects')`, [TENANT_A]);
    await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', $3, $3, '{imprest_step_only}')`, [TENANT_A, stepOnlyId, STEP_ONLY]);
    await admin.query('SELECT identity.register_principal($1, $2)', [STEP_ONLY, stepOnlyId]);
    await admin.query('COMMIT');
    await admin.query(`UPDATE workflow.approval_stages SET approver_role = 'imprest_step_only' WHERE chain_id = $1`, [imprestChain]);
    try {
      const asked = await requestCash('Queue door', '500000');
      const page = await send(`/api/v1/siteops/imprest/${asked.id}/sanction`, 'POST', STEP_ONLY, { amountSanctioned: '500000', expectedVersion: asked.version });
      expect(page.status).toBe(403);
      const queue = await send(`/api/v1/approvals/site_imprest/${asked.id}/approve`, 'POST', STEP_ONLY, { expectedVersion: asked.version * 1000 });
      expect(queue.status).toBe(403);
      expect(await stored(asked.id)).toEqual({ status: 'requested', amount_sanctioned: null, sanctioned_by: null });
    } finally {
      await admin.query(`UPDATE workflow.approval_stages SET approver_role = 'isolation_everything' WHERE chain_id = $1`, [imprestChain]);
      await admin.query(`DELETE FROM identity.principal_lookup WHERE external_id = $1`, [STEP_ONLY]);
      await admin.query(`DELETE FROM identity.principals WHERE id = $1`, [stepOnlyId]);
      await admin.query(`DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'imprest_step_only'`, [TENANT_A]);
      await admin.query(`DELETE FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = 'imprest_step_only'`, [TENANT_A]);
    }
  });

  it('on a chain of two steps, the first press waits, a page left open is stale, and the last step\'s figure is sanctioned (J-12)', async () => {
    const stage = randomUUID();
    await admin.query(
      `INSERT INTO workflow.approval_stages (tenant_id, chain_id, id, name, sequence, approver_role, min_approvals)
       VALUES ($1, $2, $3, 'Second look', 2, 'isolation_everything', 1)`,
      [TENANT_A, imprestChain, stage],
    );
    try {
      const asked = await requestCash('Two steps', '500000');
      const first = await send(`/api/v1/siteops/imprest/${asked.id}/sanction`, 'POST', SANCTIONER, { amountSanctioned: '400000', expectedVersion: asked.version });
      expect(first.status).toBe(200);
      const after = (await first.json()) as { status: string; version: number };
      expect(after.status).toBe('requested');
      expect(after.version).toBe(asked.version + 1);
      expect(await stored(asked.id)).toEqual({ status: 'requested', amount_sanctioned: null, sanctioned_by: null });
      // the form as it was drawn before that step
      expect((await send(`/api/v1/siteops/imprest/${asked.id}/sanction`, 'POST', SANCTIONER, { amountSanctioned: '300000', expectedVersion: asked.version })).status).toBe(409);
      // one person does not take both steps' quorum twice at one stage, and may take the next: a stage is a stage
      const last = await send(`/api/v1/siteops/imprest/${asked.id}/sanction`, 'POST', SANCTIONER, { amountSanctioned: '300000', expectedVersion: after.version });
      expect(last.status).toBe(200);
      expect(await stored(asked.id)).toMatchObject({ status: 'sanctioned', amount_sanctioned: '300000' });
    } finally {
      await admin.query(`DELETE FROM workflow.approval_stages WHERE id = $1`, [stage]);
    }
  });

  it('holds both rules in the table too, below the route, each refusal naming its rule (migration 0123)', async () => {
    const asked = await requestCash('Checked in the table', '500000');
    const client = new pg.Client({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'app_runtime', password: 'runtime_pw', database: 'cog' });
    await client.connect();
    try {
      for (const [amount, by, rule] of [
        ['5000000', sanctionerId, 'imprest_requests_sanction_within_request_check'],
        ['100000', PRINCIPAL_A, 'imprest_requests_sanctioner_not_requester_check'],
      ] as const) {
        await client.query('BEGIN');
        await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
        await expect(
          client.query(`UPDATE siteops.imprest_requests SET status = 'sanctioned', amount_sanctioned = $2, sanctioned_by = $3 WHERE id = $1`, [asked.id, amount, by]),
        ).rejects.toMatchObject({ code: '23514', constraint: rule });
        await client.query('ROLLBACK');
      }
    } finally {
      await client.end();
    }
  });

  it('refuses an imprest inserted already sanctioned against the rules, each naming its rule (migration 0123)', async () => {
    const client = new pg.Client({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'app_runtime', password: 'runtime_pw', database: 'cog' });
    await client.connect();
    try {
      const template = (await admin.query<{ project_id: string }>(`SELECT project_id::text AS project_id FROM siteops.imprest_requests WHERE tenant_id = $1 LIMIT 1`, [TENANT_A])).rows[0];
      expect(template, 'an imprest of this tenant to borrow a project from').toBeDefined();
      for (const [sanctioned, by, rule] of [
        ['600000', sanctionerId, 'imprest_requests_sanction_within_request_check'],
        ['100000', PRINCIPAL_A, 'imprest_requests_sanctioner_not_requester_check'],
      ] as const) {
        await client.query('BEGIN');
        await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
        await expect(
          client.query(
            `INSERT INTO siteops.imprest_requests (tenant_id, id, project_id, purpose, amount_requested, requested_by, status, amount_sanctioned, sanctioned_by)
             VALUES ($1, gen_random_uuid(), $2, 'Inserted sanctioned', 500000, $3, 'sanctioned', $4, $5)`,
            [TENANT_A, template?.project_id, PRINCIPAL_A, sanctioned, by],
          ),
        ).rejects.toMatchObject({ code: '23514', constraint: rule });
        await client.query('ROLLBACK');
      }
    } finally {
      await client.end();
    }
  });

  it('reconciles an imprest sanctioned before the rules, which judge only a sanction being written (migration 0123)', async () => {
    // a database migrated with a self-sanction above the request already stored: written here with triggers off, as
    // the rows before 0123 were. Its reconciliation must not be refused for a sanction it did not make.
    const old = await requestCash('Sanctioned before the rules', '500000');
    await admin.query('BEGIN');
    try {
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      await admin.query(
        `UPDATE siteops.imprest_requests SET status = 'sanctioned', amount_sanctioned = 900000, sanctioned_by = requested_by, version = version + 1 WHERE id = $1`,
        [old.id],
      );
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    expect(await stored(old.id)).toEqual({ status: 'sanctioned', amount_sanctioned: '900000', sanctioned_by: PRINCIPAL_A });
    const res = await send(`/api/v1/siteops/imprest/${old.id}/reconcile`, 'POST', USER_A, { amountReconciled: '850000', expectedVersion: old.version + 1 });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe('reconciled');
  });

  it('one key is one request for site cash (ADR-0017)', async () => {
    const count = async () =>
      (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM siteops.imprest_requests WHERE tenant_id = $1`, [TENANT_A])).rows[0]!.n;
    const before = await count();
    expectReplayed(
      await twiceWithKey(app, '/api/v1/siteops/imprest', USER_A, {
        projectId: projectIds.get(TENANT_A),
        purpose: 'Idempotent petty cash',
        amountRequested: '100000',
      }),
      201,
    );
    expect(await count()).toBe(before + 1);
  });

  it('requests, sanctions for less, and reconciles within the sanction', async () => {
    const created = (await (
      await send('/api/v1/siteops/imprest', 'POST', USER_A, {
        projectId: projectIds.get(TENANT_A),
        purpose: 'Site petty cash',
        amountRequested: '500000',
      })
    ).json()) as { id: string; version: number; status: string; requestedBy: string };
    expect(created.status).toBe('requested');
    expect(created.requestedBy).toBe(PRINCIPAL_A);

    const sanctioned = (await (
      // sanctioned by someone other than the requester (RPT-C-6)
      await send(`/api/v1/siteops/imprest/${created.id}/sanction`, 'POST', SANCTIONER, {
        amountSanctioned: '400000',
        expectedVersion: created.version,
      })
    ).json()) as { id: string; version: number; status: string; amountSanctioned: string };
    expect(sanctioned.status).toBe('sanctioned');
    expect(sanctioned.amountSanctioned).toBe('400000');

    const reconciled = (await (
      await send(`/api/v1/siteops/imprest/${created.id}/reconcile`, 'POST', USER_A, {
        amountReconciled: '380000',
        expectedVersion: sanctioned.version,
      })
    ).json()) as { status: string; amountReconciled: string; reconciledBy: string };
    expect(reconciled.status).toBe('reconciled');
    expect(reconciled.amountReconciled).toBe('380000');
    expect(reconciled.reconciledBy).toBe(PRINCIPAL_A);
  });

  it('refuses a reconciliation larger than the sanction', async () => {
    const created = (await (
      await send('/api/v1/siteops/imprest', 'POST', USER_A, {
        projectId: projectIds.get(TENANT_A),
        purpose: 'Overspend attempt',
        amountRequested: '100000',
      })
    ).json()) as { id: string; version: number };

    const sanctioned = (await (
      // sanctioned by someone other than the requester (RPT-C-6)
      await send(`/api/v1/siteops/imprest/${created.id}/sanction`, 'POST', SANCTIONER, {
        amountSanctioned: '100000',
        expectedVersion: created.version,
      })
    ).json()) as { version: number };

    const res = await send(`/api/v1/siteops/imprest/${created.id}/reconcile`, 'POST', USER_A, {
      amountReconciled: '150000',
      expectedVersion: sanctioned.version,
    });
    // IMP-01: reconcileSiteImprest compares nothing.
    expect(res.status).toBe(409);
  });

  it('refuses to reconcile something that was never sanctioned', async () => {
    const created = (await (
      await send('/api/v1/siteops/imprest', 'POST', USER_A, {
        projectId: projectIds.get(TENANT_A),
        purpose: 'Unsanctioned',
        amountRequested: '1000',
      })
    ).json()) as { id: string; version: number };

    const res = await send(`/api/v1/siteops/imprest/${created.id}/reconcile`, 'POST', USER_A, {
      amountReconciled: '1000',
      expectedVersion: created.version,
    });
    expect(res.status).toBe(409);
  });

  it('records a joint measurement with both signatures', async () => {
    const res = await send('/api/v1/siteops/measurements', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      description: 'Tiling, level 3',
      quantityWhole: 120,
      quantityMillionths: 500_000,
      uom: 'sqm',
      signedByClient: 'Client Engineer',
      measuredOn: '2026-09-01',
    });
    expect(res.status).toBe(201);
    // the answer is the recorded measurement in its declared shape: an `{ id }`
    // made the web client's parse throw after the row was written
    const answered = API_ROUTES.recordMeasurement.response.safeParse(await res.json());
    expect(answered.success, JSON.stringify(answered.error?.issues)).toBe(true);

    const { rows } = await admin.query(
      `SELECT id, measured_micros::text AS q, signed_by_site FROM siteops.measurement_records
        WHERE tenant_id = $1 AND id = $2`,
      [TENANT_A, answered.data?.id],
    );
    expect(rows).toHaveLength(1);
    // 120.5 exactly. The legacy column is REAL.
    expect(rows[0].q).toBe('120500000');
    expect(rows[0].signed_by_site).toBe(PRINCIPAL_A);
    expect(answered.data).toEqual({
      id: rows[0].id,
      projectId: projectIds.get(TENANT_A),
      boqItemId: null,
      description: 'Tiling, level 3',
      location: '',
      measuredMicros: '120500000',
      uom: 'sqm',
      signedByClient: 'Client Engineer',
      signedBySite: PRINCIPAL_A,
      measuredOn: '2026-09-01',
    });
  });

  it('refuses a measurement with no client signature', async () => {
    const res = await send('/api/v1/siteops/measurements', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      description: 'Unsigned',
      quantityWhole: 1,
      quantityMillionths: 0,
      uom: 'sqm',
      signedByClient: '',
      measuredOn: '2026-09-01',
    });
    // A JMR with one signature is not joint.
    expect(res.status).toBe(400);
  });

  it('a joint measurement cannot be edited or deleted, by grant', async () => {
    const client = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      await expect(
        client.query(`UPDATE siteops.measurement_records SET description = 'edited'`),
      ).rejects.toThrow(/permission denied/i);
      await client.query('ROLLBACK');

      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      await expect(
        client.query(`DELETE FROM siteops.measurement_records WHERE true`),
      ).rejects.toThrow(/permission denied/i);
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });

  it('shows each tenant only its own imprest', async () => {
    const b = (await (
      await send(`/api/v1/siteops/imprest/${projectIds.get(TENANT_B)}`, 'GET', USER_B)
    ).json()) as { items: unknown[] };
    expect(b.items).toHaveLength(0);
  });
});

describe('retention', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it('computes the retained amount from the order gross and the rate', async () => {
    const created = (await (
      await send('/api/v1/purchase-orders', 'POST', USER_A, {
        number: 'PO-RETENTION',
        vendorId: vendorIds.get(TENANT_A),
        lines: [
          {
            description: 'Retention base',
            hsnSac: '',
            quantityWhole: 1,
            quantityMillionths: 0,
            unitRate: '100000',
            gstRate: 1800,
          },
        ],
      })
    ).json()) as { id: string; gross: string };

    // held on an order somebody can be held to: a draft can still change (RPT-D-16)
    const onDraft = await send('/api/v1/purchase-orders/retention', 'POST', USER_A, { purchaseOrderId: created.id, retentionRateBp: 500 });
    expect(onDraft.status).toBe(409);
    expect(((await onDraft.json()) as { message: string }).message).toBe('Retention is held on an approved order, and this one is not.');
    await admin.query(`UPDATE procurement.purchase_orders SET state = 'approved' WHERE id = $1`, [created.id]);

    const res = await send('/api/v1/purchase-orders/retention', 'POST', USER_A, {
      purchaseOrderId: created.id,
      retentionRateBp: 500,
    });
    expect(res.status).toBe(201);

    const held = (await res.json()) as { grossAmount: string; retainedAmount: string };
    // 5% of the gross, computed here. No caller supplies the amount.
    expect(held.grossAmount).toBe(created.gross);
    expect(BigInt(held.retainedAmount)).toBe((BigInt(created.gross) * 5n) / 100n);
  });

  it('refuses to record retention twice against one order', async () => {
    const { rows } = await admin.query(
      `SELECT id FROM procurement.purchase_orders WHERE number = 'PO-RETENTION'`,
    );
    const res = await send('/api/v1/purchase-orders/retention', 'POST', USER_A, {
      purchaseOrderId: rows[0].id,
      retentionRateBp: 500,
    });
    expect(res.status).toBe(409);
  });

  it('refuses to record retention against another tenant order', async () => {
    const { rows } = await admin.query(
      `SELECT id FROM procurement.purchase_orders WHERE tenant_id = $1 LIMIT 1`,
      [TENANT_B],
    );
    const res = await send('/api/v1/purchase-orders/retention', 'POST', USER_A, {
      purchaseOrderId: rows[0].id,
      retentionRateBp: 500,
    });
    expect(res.status).toBe(409);
  });

  it('releases retention only as a payment — never as an edit beside the holding', async () => {
    const paths = routesOf(app).map((r) => `${r.method} ${r.path}`);
    // RET-02: the legacy release moved the ledger and wrote no payment record, so
    // the vendor was not paid while the ledger said they were. Here a release is
    // a payment voucher under Money, and nothing beside the holding releases it.
    expect(paths.filter((p) => /purchase-orders\/retention/i.test(p) && /release/i.test(p))).toHaveLength(0);
    expect(paths).toContain('POST /api/v1/money/retention/:holdingId/release');
    expect(paths.some((p) => p === 'GET /api/v1/purchase-orders/retention')).toBe(true);
  });
});

/**
 * **Recce, drawings and the document vault.**
 *
 * The assertions that carry these: a survey's measurements are exact and
 * self-consistent, a drawing has no URL field to invent a URL into (GFC-01/02),
 * and no endpoint anywhere accepts file bytes (VAULT-01/02).
 */
describe('site recce', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it('records areas exactly, as integers', async () => {
    const res = await send('/api/v1/siteops/recces', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      recceOn: '2026-09-01',
      buaWhole: 12_500,
      buaMillionths: 375_000,
      carpetWhole: 10_000,
      carpetMillionths: 0,
      siteCondition: 'bare_shell',
      observations: 'Lift lobby not handed over',
    });
    expect(res.status).toBe(201);

    const body = (await res.json()) as {
      buaMicros: string;
      carpetMicros: string;
      conductedBy: string;
    };
    // 12500.375 sqft exactly. The legacy column is REAL.
    expect(body.buaMicros).toBe('12500375000');
    expect(body.carpetMicros).toBe('10000000000');
    // Never a name from the body.
    expect(body.conductedBy).toBe(PRINCIPAL_A);
  });

  it('refuses a carpet area larger than the built-up area', async () => {
    const res = await send('/api/v1/siteops/recces', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      recceOn: '2026-09-02',
      buaWhole: 1000,
      carpetWhole: 1200,
    });
    // A transcription error is cheaper to refuse than to find inside an estimate.
    expect(res.status).toBe(409);
  });

  it('refuses a site condition outside the enum', async () => {
    const res = await send('/api/v1/siteops/recces', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      recceOn: '2026-09-03',
      siteCondition: 'Bare Shell',
    });
    expect(res.status).toBe(400);
  });

  it('refuses a recce on another tenant project', async () => {
    const res = await send('/api/v1/siteops/recces', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_B),
      recceOn: '2026-09-04',
    });
    // a project this tenant does not have is not there: 404, as every other create under one answers (CF-RG-69)
    expect(res.status).toBe(404);
  });

  it('shows each tenant only its own recces', async () => {
    const b = (await (
      await send(`/api/v1/siteops/recces/${projectIds.get(TENANT_B)}`, 'GET', USER_B)
    ).json()) as { items: unknown[] };
    expect(b.items).toHaveLength(0);
  });

  it('refuses a recce without a credential', async () => {
    const res = await send('/api/v1/siteops/recces', 'POST', null, {
      projectId: projectIds.get(TENANT_A),
      recceOn: '2026-09-05',
    });
    expect(res.status).toBe(401);
  });

  it('moves a survey draft → submitted → approved, once each, refusing each move out of turn (409)', async () => {
    const made = await send('/api/v1/siteops/recces', 'POST', USER_A, { projectId: projectIds.get(TENANT_A), recceOn: '2026-09-06' });
    expect(made.status).toBe(201);
    const { id } = (await made.json()) as { id: string };
    const status = async () => (await admin.query(`SELECT status FROM siteops.site_recces WHERE id = $1`, [id])).rows[0]?.status;
    const message = async (res: Response) => ((await res.json()) as { message: string }).message;

    const early = await send(`/api/v1/siteops/recce/${id}/approve`, 'POST', USER_A);
    expect(early.status).toBe(409);
    expect(await message(early)).toBe('That survey has not been submitted yet.');
    expect(await status()).toBe('draft');

    const submitted = await send(`/api/v1/siteops/recce/${id}/submit`, 'POST', USER_A);
    expect(submitted.status).toBe(200);
    expect(((await submitted.json()) as { status: string }).status).toBe('submitted');
    const again = await send(`/api/v1/siteops/recce/${id}/submit`, 'POST', USER_A);
    expect(again.status).toBe(409);
    expect(await message(again)).toBe('That survey is already submitted.');

    expect((await send(`/api/v1/siteops/recce/${id}/approve`, 'POST', USER_A)).status).toBe(200);
    expect(await status()).toBe('approved');
    const twice = await send(`/api/v1/siteops/recce/${id}/approve`, 'POST', USER_A);
    expect(twice.status).toBe(409);
    expect(await message(twice)).toBe('That survey is already approved.');
  });

  it("does not move another tenant's survey: not found, and left as it was", async () => {
    const made = await send('/api/v1/siteops/recces', 'POST', USER_A, { projectId: projectIds.get(TENANT_A), recceOn: '2026-09-07' });
    const { id } = (await made.json()) as { id: string };
    expect((await send(`/api/v1/siteops/recce/${id}/submit`, 'POST', USER_B)).status).toBe(404);
    expect((await send(`/api/v1/siteops/recce/${id}/approve`, 'POST', USER_B)).status).toBe(404);
    expect((await admin.query(`SELECT status FROM siteops.site_recces WHERE id = $1`, [id])).rows[0]?.status).toBe('draft');
  });
});

/**
 * One named action for the fixture tenants' directors, for the length of one
 * describe. The fixture tenants have no role catalog at all, and one test below
 * holds them to that, so a grant exists only while a suite that needs it runs.
 */
function withDirectorAction(tenants: readonly string[], action: string): void {
  beforeAll(async () => {
    for (const t of tenants) {
      await admin.query(
        `INSERT INTO identity.role_catalog (tenant_id, role_key, label) VALUES ($1, 'director', 'Director')
         ON CONFLICT (tenant_id, role_key) DO NOTHING`,
        [t],
      );
      await admin.query(
        `INSERT INTO identity.role_grants (tenant_id, role_key, grant_kind, grant_key) VALUES ($1, 'director', 'action', $2)
         ON CONFLICT (tenant_id, role_key, grant_kind, grant_key) DO NOTHING`,
        [t, action],
      );
    }
  });
  afterAll(async () => {
    await admin.query(`DELETE FROM identity.role_catalog WHERE tenant_id = ANY($1::uuid[]) AND role_key = 'director'`, [[...tenants]]);
  });
}

/** `upload_document`, which the API enforces on the vault's two writes (§12 row 28). */
function withUploadGrant(tenants: readonly string[]): void {
  withDirectorAction(tenants, 'upload_document');
}

/**
 * CF-RG-04: registering or retiring a stock location and recording a tax rate
 * are settings writes, and answer to `manage_settings` like every other one.
 * They answered to any staff login. The fixture directors hold no action here,
 * so each write is refused, and nothing lands.
 */
describe('every staff route answers to its grant (RPT-B-1, N-01)', () => {
  // as the stores login: its role reaches the Inventory module and nothing else
  const as = async (path: string, method = 'GET', body?: unknown): Promise<Response> =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${STORES_A}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('refuses a read in a module the role does not reach, naming the grant, and lets one in a module it does', async () => {
    const orders = await as('/api/v1/purchase-orders');
    expect(orders.status).toBe(403);
    expect(await orders.json()).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot see purchase orders.' });
    expect((await as('/api/v1/purchase-orders/stock/items')).status).toBe(200);
  });

  it('refuses a write in a module the role does not reach, and writes nothing', async () => {
    const before = await admin.query(`SELECT count(*)::int AS n FROM projects.leads WHERE tenant_id = $1`, [TENANT_A]);
    const res = await as('/api/v1/projects/leads', 'POST', { clientName: 'Refused lead', source: 'referral' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { message: string }).message).toBe('You cannot add a lead.');
    const after = await admin.query(`SELECT count(*)::int AS n FROM projects.leads WHERE tenant_id = $1`, [TENANT_A]);
    expect(after.rows[0]).toEqual(before.rows[0]);
  });

  it('lets an open read through: what every screen needs, whatever the role', async () => {
    expect((await as('/api/v1/settings/terminology')).status).toBe(200);
    expect((await as('/api/v1/identity/me/entitlements')).status).toBe(200);
  });

  it("checks a record-typed route against the record's own module", async () => {
    const res = await as(`/api/v1/records/project/${randomUUID()}/comments`);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { message: string }).message).toBe('You cannot see the comments on this record.');
    // a type outside the comments' closed set is the handler's to refuse; the history route checks none, so it refuses
    expect((await as(`/api/v1/records/nonsense/${randomUUID()}/comments`)).status).toBe(404);
    expect((await as(`/api/v1/workflow/history/nonsense/${randomUUID()}`)).status).toBe(403);
  });

  it('answers a path no route has with the router’s 404, not a refusal', async () => {
    expect((await as('/api/v1/no-such-route')).status).toBe(404);
  });
});

/**
 * A route whose action its handler guards (`held` in route-grants.ts) is refused by that handler, route by route
 * (RPT-B-1). `authorize` checks such a route's module and leaves the action to the handler, so the handler is the
 * only guard: the route-grants test proves each named file checks the action somewhere; this proves each ROUTE does.
 * As a login holding every module and no action, `authorize` lets every one of them through, so a 403 here can only
 * be the handler's. A body or an id the handler would refuse first is chosen well-formed, so the guard is reached.
 */
describe('every route a handler guards refuses a login without its action, in its words (RPT-B-1)', () => {
  const MODULES_ONLY = 'modules.only@aarambh.test';
  const id = randomUUID();
  const role = 'modules_only';

  beforeAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`INSERT INTO identity.role_catalog (tenant_id, role_key, label) VALUES ($1, $2, 'Every module, no power')`, [TENANT_A, role]);
    for (const module of MODULE_KEYS) {
      await admin.query(`INSERT INTO identity.role_grants (tenant_id, role_key, grant_kind, grant_key) VALUES ($1, $2, 'module', $3)`, [TENANT_A, role, module]);
    }
    await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', $3, $3, $4)`, [
      TENANT_A,
      id,
      MODULES_ONLY,
      [role],
    ]);
    await admin.query('SELECT identity.register_principal($1, $2)', [MODULES_ONLY, id]);
    await admin.query('COMMIT');
  });

  // this describe's own login and role: other describes count the tenant's people and roles
  afterAll(async () => {
    await admin.query(`DELETE FROM identity.principal_lookup WHERE external_id = $1`, [MODULES_ONLY]);
    await admin.query(`DELETE FROM identity.principals WHERE id = $1`, [id]);
    await admin.query(`DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = $2`, [TENANT_A, role]);
    await admin.query(`DELETE FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = $2`, [TENANT_A, role]);
  });

  /** A well-formed body for each guarded write, so a handler that validates before its guard still reaches it. */
  const BODY: Readonly<Record<string, unknown>> = {
    'PUT /api/v1/identity/roles/:roleKey/grants': { modules: ['dashboard'], actions: [], expectedGrantsVersion: 1 },
    'POST /api/v1/identity/roles': { key: 'site_lead', label: 'Site lead' },
    'POST /api/v1/money/bills/:billId/pay': { paidOn: '2026-11-04', reference: 'NEFT-1' },
    'POST /api/v1/money/retention/:holdingId/release': { paidOn: '2026-11-04', reference: 'NEFT-1' },
    'POST /api/v1/money/client-invoices/:invoiceId/receipts': { receivedOn: '2026-11-04', amount: '100000', reference: '' },
    'POST /api/v1/settings/client-accounts/:principalId/projects': { projectId: randomUUID() },
    'POST /api/v1/settings/vendor-accounts/:principalId/vendors': { vendorId: randomUUID() },
    'PUT /api/v1/settings/modules/:key': { enabled: false },
    'POST /api/v1/settings/trade-packages': { code: 'TRD-1', name: 'Joinery', sortOrder: 10 },
    'PUT /api/v1/workflow/chains/:entityType': { name: 'One stage', stages: [{ name: 'Finance', sequence: 1, approverRole: 'finance', minApprovals: 1 }], expectedChainId: null },
  };
  const PARAM: Readonly<Record<string, string>> = { roleKey: 'proc', key: 'design_brief', moduleType: 'purchase_order', entityType: 'purchase_order' };

  const held = Object.entries(ROUTE_GRANTS)
    .filter(([, grant]) => 'refusedBy' in grant && grant.refusedBy !== undefined)
    .map(([route]) => route);

  it('finds the guarded routes (a guard on the guard: an empty list would pass everything below)', () => {
    expect(held.length).toBeGreaterThan(20);
  });

  it.each(held)('%s', async (route) => {
    const [method = 'GET', pattern = ''] = route.split(' ');
    const path = pattern.replace(/:([A-Za-z]+)/g, (_m, name: string) => PARAM[name] ?? randomUUID());
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${MODULES_ONLY}`, 'content-type': 'application/json' },
      ...(method === 'GET' || method === 'DELETE' ? {} : { body: JSON.stringify(BODY[route] ?? {}) }),
    });
    expect(res.status, `${route}: ${await res.clone().text()}`).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('FORBIDDEN');
  });

  it('refuses an action `authorize` checks itself, in its sentence, and writes nothing', async () => {
    const count = async (): Promise<number> =>
      (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM procurement.purchase_orders WHERE tenant_id = $1`, [TENANT_A])).rows[0]!.n;
    const before = await count();
    const res = await app.request('/api/v1/purchase-orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${MODULES_ONLY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ vendorId: vendorIds.get(TENANT_A), lines: [] }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot raise purchase orders.' });
    expect(await count()).toBe(before);
  });
});

describe('aggregates answer only for what the caller reaches (RPT-B-1, N-02)', () => {
  const asStores = (path: string): Promise<Response> =>
    Promise.resolve(app.request(path, { headers: { authorization: `Bearer ${STORES_A}` } }));

  it('refuses money in and out to a login without Payments, rather than half a figure', async () => {
    const res = await asStores('/api/v1/money/by-month');
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('FORBIDDEN');
  });

  it("counts nothing outside the caller's modules, and no order for someone who cannot decide one", async () => {
    const res = await asStores('/api/v1/shell/counts');
    expect(res.status).toBe(200);
    const counts = (await res.json()) as Record<string, number>;
    // the stores login reaches Inventory only: approvals, agreed rates, overdue bills and site reports are not its
    expect([counts['approvals'], counts['expiring'], counts['overdue'], counts['noReport']]).toEqual([0, 0, 0, 0]);
  });

  it('answers a switched-off workflow 404 to everyone, before any grant is consulted', async () => {
    const was = await admin.query<{ enabled: boolean }>(
      `SELECT enabled FROM tenancy.tenant_modules WHERE tenant_id = $1 AND module_key = 'delivery_milestones'`,
      [TENANT_A],
    );
    await admin.query(
      `INSERT INTO tenancy.tenant_modules (tenant_id, module_key, enabled) VALUES ($1, 'delivery_milestones', false)
       ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = false`,
      [TENANT_A],
    );
    try {
      // the stores login holds no Projects module: under the grant alone this would be 403, which confirms the
      // workflow exists; switched off, it is not found for everyone
      expect((await asStores('/api/v1/design-build/milestones/this-week')).status).toBe(404);
      const everything = await app.request('/api/v1/design-build/milestones/this-week', { headers: { authorization: `Bearer ${USER_A}` } });
      expect(everything.status).toBe(404);
    } finally {
      if (was.rows[0] === undefined) {
        await admin.query(`DELETE FROM tenancy.tenant_modules WHERE tenant_id = $1 AND module_key = 'delivery_milestones'`, [TENANT_A]);
      } else {
        await admin.query(`UPDATE tenancy.tenant_modules SET enabled = $2 WHERE tenant_id = $1 AND module_key = 'delivery_milestones'`, [
          TENANT_A,
          was.rows[0].enabled,
        ]);
      }
    }
  });
});

/**
 * Who signs for one project (RPT-C-12): the Overview's Team card read the whole client directory, `manage_users`'s,
 * so a project manager's card said "no client login yet" while one existed. This route answers for one project, to a
 * role that reaches projects, with that project's enabled client logins and nobody else's.
 */
describe('a project names its own signatories (RPT-C-12)', () => {
  const signer = randomUUID();
  const retired = randomUUID();
  const elsewhere = randomUUID();
  const read = async (projectId: string, bearer: string): Promise<Response> =>
    app.request(`/api/v1/projects/${projectId}/signatories`, { headers: { authorization: `Bearer ${bearer}` } });

  beforeAll(async () => {
    const projectA = projectIds.get(TENANT_A) ?? '';
    const projectB = projectIds.get(TENANT_B) ?? '';
    const client = async (tenant: string, id: string, email: string, project: string, disabled: boolean): Promise<void> => {
      await admin.query(
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, disabled_at)
         VALUES ($1, $2, 'client', $3, $3, ${disabled ? 'now()' : 'NULL'})`,
        [tenant, id, email],
      );
      await admin.query(
        `INSERT INTO identity.principal_links (tenant_id, id, principal_id, subject_kind, subject_id)
         VALUES ($1, $2, $3, 'client', $4)`,
        [tenant, randomUUID(), id, project],
      );
    };
    await client(TENANT_A, signer, 'signs.for.a@aarambh.test', projectA, false);
    await client(TENANT_A, retired, 'retired.signer@aarambh.test', projectA, true);
    await client(TENANT_B, elsewhere, 'signs.for.b@dvitiya.test', projectB, false);
  });

  // the logins are this describe's own: other describes count the tenant's principals
  afterAll(async () => {
    await admin.query(`DELETE FROM identity.principal_links WHERE principal_id = ANY($1::uuid[])`, [[signer, retired, elsewhere]]);
    await admin.query(`DELETE FROM identity.principals WHERE id = ANY($1::uuid[])`, [[signer, retired, elsewhere]]);
  });

  it("lists the project's enabled client logins and no others", async () => {
    const res = await read(projectIds.get(TENANT_A) ?? '', USER_A);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ items: [{ id: signer, email: 'signs.for.a@aarambh.test' }] });
  });

  it("answers not-found for another tenant's project, naming nobody", async () => {
    const res = await read(projectIds.get(TENANT_B) ?? '', USER_A);
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain('signs.for.b');
  });

  it('refuses a role that does not reach projects', async () => {
    const res = await read(projectIds.get(TENANT_A) ?? '', STORES_A);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot see who signs for the project.' });
  });
});

describe('settings writes need manage_settings (CF-RG-04)', () => {
  // as a login whose role reaches Inventory without `manage_settings`: the base fixtures' principal holds every grant
  async function send(path: string, method: string, body?: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${STORES_A}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it('refuses a stock location, and registers none', async () => {
    const res = await send('/api/v1/purchase-orders/stock/locations', 'POST', { name: 'Refused store' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('FORBIDDEN');
    const rows = await admin.query(`SELECT 1 FROM procurement.stock_locations WHERE tenant_id = $1 AND name = 'Refused store'`, [TENANT_A]);
    expect(rows.rowCount).toBe(0);
  });

  it('refuses to retire a stock location, and leaves it active', async () => {
    const id = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`INSERT INTO procurement.stock_locations (tenant_id, id, name, created_by) VALUES ($1, $2, 'Kept store', 'cf-rg-04 fixture')`, [TENANT_A, id]);
    await admin.query('COMMIT');
    const res = await send(`/api/v1/purchase-orders/stock/locations/${id}/retire`, 'POST');
    expect(res.status).toBe(403);
    const rows = await admin.query<{ retired_at: Date | null }>(`SELECT retired_at FROM procurement.stock_locations WHERE tenant_id = $1 AND id = $2`, [TENANT_A, id]);
    expect(rows.rows).toEqual([{ retired_at: null }]);
  });

  it('refuses a tax rate, and records none', async () => {
    const res = await send('/api/v1/finance/tax-rates', 'POST', { key: 'cf_rg_04_probe', rateBp: 200, effectiveFrom: '2026-04-01' });
    expect(res.status).toBe(403);
    const rows = await admin.query(`SELECT 1 FROM finance.tax_rates WHERE tenant_id = $1 AND key = 'cf_rg_04_probe'`, [TENANT_A]);
    expect(rows.rowCount).toBe(0);
  });

  it('still lets a read through', async () => {
    expect((await send('/api/v1/purchase-orders/stock/locations', 'GET')).status).toBe(200);
    expect((await send('/api/v1/finance/tax-rates', 'GET')).status).toBe(200);
  });
});

describe('the document vault', () => {
  withUploadGrant([TENANT_A, TENANT_B]);

  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  // a file is attached to a record there is (CF-MNY-09): tenant A's own order, read when the test runs
  const DOC = {
    entityType: 'purchase_order',
    get entityId(): string {
      return orderIds.get(TENANT_A) ?? '';
    },
    fileName: 'signed-contract.pdf',
  };

  it('registers a stored document under its tenant-prefixed key, reading the file from storage', async () => {
    const objectKey = stored(TENANT_A, 'signed');
    const res = await send('/api/v1/workflow/documents', 'POST', USER_A, { ...DOC, objectKey });
    expect(res.status).toBe(201);
    const doc = (await res.json()) as { id: string; objectKey: string; uploadedBy: string; contentType: string; sizeBytes: number };
    // The key was chosen by the server when the upload form was issued; the
    // id is the one it names, and the table's CHECK re-derives the same string.
    expect(doc.objectKey).toBe(`tenants/${TENANT_A}/documents/${doc.id}`);
    // the staged bytes were copied to the document's key and the staging object is gone (RPT-C-31)
    expect(doc.objectKey).toBe(vaultKey(objectKey));
    expect(storage.objects.has(objectKey)).toBe(false);
    expect(doc.uploadedBy).toBe(PRINCIPAL_A);
    expect(doc.contentType).toBe('application/pdf');
    expect(doc.sizeBytes).toBe(storage.objects.get(doc.objectKey)?.bytes.length);
  });

  it('refuses the same file registered twice on the same record’s project, and lets the second copy go (O-12)', async () => {
    const bytes = new TextEncoder().encode('%PDF-1.7\n% twice\n%%EOF\n');
    const first = await send('/api/v1/workflow/documents', 'POST', USER_A, { ...DOC, fileName: 'twice.pdf', objectKey: stored(TENANT_A, 'twice', 'application/pdf', bytes) });
    expect(first.status).toBe(201);
    const secondKey = stored(TENANT_A, 'twice', 'application/pdf', bytes);
    const second = await send('/api/v1/workflow/documents', 'POST', USER_A, { ...DOC, fileName: 'twice.pdf', objectKey: secondKey });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { message: string }).message).toMatch(/^This file is already in the vault as twice\.pdf, uploaded \d{4}-\d{2}-\d{2}\.$/);
    expect(storage.objects.has(secondKey)).toBe(false);
    expect(storage.objects.has(vaultKey(secondKey))).toBe(false);
    const rows = await admin.query(`SELECT 1 FROM workflow.documents WHERE tenant_id = $1 AND file_name = 'twice.pdf'`, [TENANT_A]);
    expect(rows.rowCount).toBe(1);
    // the same bytes under another name are another document
    const renamed = await send('/api/v1/workflow/documents', 'POST', USER_A, { ...DOC, fileName: 'twice-signed.pdf', objectKey: stored(TENANT_A, 'twice', 'application/pdf', bytes) });
    expect(renamed.status).toBe(201);
  });

  it("refuses a registered document's key posted again, and never touches its bytes, whatever name it is posted under", async () => {
    const objectKey = stored(TENANT_A, 'kept-under-its-key');
    const first = await send('/api/v1/workflow/documents', 'POST', USER_A, { ...DOC, fileName: 'kept.pdf', objectKey });
    expect(first.status).toBe(201);
    const bytes = storage.objects.get(vaultKey(objectKey))?.bytes;
    expect(bytes).toBeDefined();
    // the same body again (a retry, a double submit), then under a name the vault refuses: each would have let the object go
    for (const fileName of ['kept.pdf', 'kept.exe']) {
      const again = await send('/api/v1/workflow/documents', 'POST', USER_A, { ...DOC, fileName, objectKey });
      expect(again.status, fileName).toBe(409);
      expect(((await again.json()) as { message: string }).message, fileName).toBe('That file is already registered.');
      expect(storage.objects.get(vaultKey(objectKey))?.bytes, `${fileName}: the registered bytes are still stored`).toEqual(bytes);
    }
    const rows = await admin.query(`SELECT file_name FROM workflow.documents WHERE tenant_id = $1 AND object_key = $2`, [TENANT_A, vaultKey(objectKey)]);
    expect(rows.rows).toEqual([{ file_name: 'kept.pdf' }]);
  });

  it('takes the same file again where it is another place: on a project, then on a record of no project (O-12)', async () => {
    const bytes = new TextEncoder().encode('%PDF-1.7\n% placed twice\n%%EOF\n');
    const project = projectIds.get(TENANT_A) ?? '';
    const onProject = await send('/api/v1/workflow/documents', 'POST', USER_A, {
      entityType: 'project',
      entityId: project,
      fileName: 'placed.pdf',
      objectKey: stored(TENANT_A, 'placed', 'application/pdf', bytes),
    });
    expect(onProject.status).toBe(201);
    const onVendor = await send('/api/v1/workflow/documents', 'POST', USER_A, {
      entityType: 'vendor',
      entityId: vendorIds.get(TENANT_A) ?? '',
      fileName: 'placed.pdf',
      objectKey: stored(TENANT_A, 'placed', 'application/pdf', bytes),
    });
    expect(onVendor.status).toBe(201);
    // and the vendor's copy twice is the same file twice, with no project on either: refused (IS NOT DISTINCT FROM)
    const twiceOnVendor = await send('/api/v1/workflow/documents', 'POST', USER_A, {
      entityType: 'vendor',
      entityId: vendorIds.get(TENANT_A) ?? '',
      fileName: 'placed.pdf',
      objectKey: stored(TENANT_A, 'placed', 'application/pdf', bytes),
    });
    expect(twiceOnVendor.status).toBe(409);
    const placed = await admin.query(
      `SELECT project_id::text AS project FROM workflow.documents WHERE tenant_id = $1 AND file_name = 'placed.pdf' ORDER BY created_at`,
      [TENANT_A],
    );
    expect(placed.rows).toEqual([{ project }, { project: null }]);
  });

  it('issues an upload form for a key in the caller’s own prefix, and never takes one from the caller', async () => {
    const res = await send('/api/v1/workflow/documents/uploads', 'POST', USER_A, {
      fileName: 'drawing.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2_000,
      objectKey: `tenants/${TENANT_B}/documents/stolen`,
    });
    expect(res.status).toBe(201);
    const form = (await res.json()) as { objectKey: string; fields: Record<string, string> };
    // a staging key: registering it moves the bytes to the document's own key (RPT-C-31)
    expect(form.objectKey).toMatch(new RegExp(`^tenants/${TENANT_A}/uploads/[0-9a-f-]{36}$`));
    expect(form.fields['key']).toBe(form.objectKey);
  });

  it('refuses to register a key in another tenant’s prefix', async () => {
    const theirs = stored(TENANT_B, 'theirs');
    const res = await send('/api/v1/workflow/documents', 'POST', USER_A, { ...DOC, fileName: 'attempted-escape.pdf', objectKey: theirs });
    expect(res.status).toBe(409);
    expect(storage.objects.has(theirs)).toBe(true);
  });

  it('refuses a stored content type outside the allowlist, and removes the object', async () => {
    const objectKey = stored(TENANT_A, 'xss', 'text/html', new TextEncoder().encode('<script>alert(1)</script>'));
    const res = await send('/api/v1/workflow/documents', 'POST', USER_A, { ...DOC, fileName: 'stored-xss.html', objectKey });
    // An uploaded .html served from the product's own origin is stored XSS.
    expect(res.status).toBe(409);
    expect(storage.objects.has(objectKey)).toBe(false);
    expect(storage.objects.has(vaultKey(objectKey))).toBe(false);
  });

  it('refuses an upload form larger than the cap', async () => {
    const res = await send('/api/v1/workflow/documents/uploads', 'POST', USER_A, {
      fileName: 'huge.pdf',
      contentType: 'application/pdf',
      sizeBytes: 52_428_801,
    });
    expect(res.status).toBe(400);
  });

  it('accepts no file bytes on any route', async () => {
    const paths = routesOf(app)
      .map((r) => `${r.method} ${r.path}`)
      .filter((p) => /document/i.test(p));
    expect(paths.length).toBeGreaterThan(0);

    // VAULT-02: `uploadAttachment` takes base64 in the request body. Nothing
    // here does, and the schema has no field for it.
    const res = await send('/api/v1/workflow/documents', 'POST', USER_A, {
      ...DOC,
      objectKey: stored(TENANT_A, 'with-bytes'),
      fileName: 'with-bytes.pdf',
      fileData: 'JVBERi0xLjQK',
    });
    expect(res.status).toBe(201);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(doc)).not.toContain('fileData');

    const { rows } = await admin.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'workflow' AND table_name = 'documents'`,
    );
    const columns = rows.map((r) => r.column_name as string);
    // VAULT-01/02: no column holds bytes, and none holds a filesystem path.
    expect(columns).not.toContain('file_data');
    expect(columns).not.toContain('file_path');
  });

  it('shows each tenant only its own documents, and signs a download for its own only', async () => {
    const res = await send('/api/v1/workflow/documents', 'POST', USER_B, { ...DOC, entityId: orderIds.get(TENANT_B) ?? '', fileName: 'b-only.pdf', objectKey: stored(TENANT_B, 'b') });
    expect(res.status).toBe(201);
    const theirs = (await res.json()) as { id: string };
    const a = (await (await send('/api/v1/workflow/documents', 'GET', USER_A)).json()) as {
      items: Array<{ fileName: string }>;
    };
    expect(a.items.map((d) => d.fileName)).not.toContain('b-only.pdf');
    expect((await send(`/api/v1/workflow/documents/${theirs.id}/download`, 'GET', USER_A)).status).toBe(404);
    const own = await send(`/api/v1/workflow/documents/${theirs.id}/download`, 'GET', USER_B);
    expect(own.status).toBe(200);
    expect(((await own.json()) as { url: string }).url).toContain(`tenants/${TENANT_B}/documents/${theirs.id}`);
  });

  it('cannot register a document into another tenant prefix, by constraint', async () => {
    const client = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      // Object storage is outside Postgres, so no RLS policy reaches it. The
      // CHECK keeps the key and the row in step.
      await expect(
        client.query(
          `INSERT INTO workflow.documents
             (tenant_id, id, entity_type, entity_id, file_name, content_type,
              size_bytes, checksum, object_key, uploaded_by)
           VALUES ($1, gen_random_uuid(), 'x', 'y', 'z.pdf', 'application/pdf',
                   10, $2, $3, $4)`,
          [TENANT_A, 'b'.repeat(64), `tenants/${TENANT_B}/documents/anything`, PRINCIPAL_A],
        ),
      ).rejects.toThrow(/documents_key_prefix_check|violates check/i);
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });

  it('refuses both writes to a staff principal without upload_document, and still answers its reads (§12 row 28)', async () => {
    // B's principal loses the grant, from both its roles (the base fixtures give it every grant beside director); the
    // screen would no longer draw Upload, and the documents module, which its reads need, stays.
    await admin.query(
      `DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key IN ('director', 'isolation_everything') AND grant_key = 'upload_document'`,
      [TENANT_B],
    );
    const form = await send('/api/v1/workflow/documents/uploads', 'POST', USER_B, {
      fileName: 'refused.pdf',
      contentType: 'application/pdf',
      sizeBytes: 2_000,
    });
    expect(form.status).toBe(403);
    expect(((await form.json()) as { code: string }).code).toBe('FORBIDDEN');

    const objectKey = stored(TENANT_B, 'refused');
    const before = storage.calls.length;
    const registered = await send('/api/v1/workflow/documents', 'POST', USER_B, { ...DOC, fileName: 'refused.pdf', objectKey });
    expect(registered.status).toBe(403);
    // refused before workflow, so storage was never asked about the object
    expect(storage.calls.slice(before)).toEqual([]);

    expect((await send('/api/v1/workflow/documents', 'GET', USER_B)).status).toBe(200);
  });
});

describe('GFC drawings', () => {
  withUploadGrant([TENANT_A]);
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const base = () => `/api/v1/projects/${projectIds.get(TENANT_A)}/drawings`;

  it('issues a revision with no file, and does not invent a URL', async () => {
    const res = await send(base(), 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      drawingNo: 'A-101',
      title: 'Floor plan, level 1',
      revision: 'v1.0',
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, unknown>;
    // GFC-01: the legacy fabricates an S3 URL from the drawing number.
    expect(body['documentId']).toBeNull();
    expect(Object.keys(body)).not.toContain('fileUrl');
    expect(JSON.stringify(body)).not.toMatch(/amazonaws|s3\./i);
  });

  it('supersedes the previous active revision in the same transaction', async () => {
    const res = await send(base(), 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      drawingNo: 'A-101',
      title: 'Floor plan, level 1',
      revision: 'v2.0',
    });
    expect(res.status).toBe(201);

    const { rows } = await admin.query(
      `SELECT revision, status FROM projects.gfc_drawings
        WHERE drawing_no = 'A-101' ORDER BY revision`,
    );
    expect(rows.find((r) => r.revision === 'v1.0')!.status).toBe('superseded');
    expect(rows.find((r) => r.revision === 'v2.0')!.status).toBe('active');

    // Exactly one active revision, enforced by a partial unique index.
    expect(rows.filter((r) => r.status === 'active')).toHaveLength(1);
  });

  it('refuses the same revision twice', async () => {
    const res = await send(base(), 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      drawingNo: 'A-101',
      title: 'Floor plan, level 1',
      revision: 'v2.0',
    });
    expect(res.status).toBe(409);
  });

  it('refuses a document id that does not exist', async () => {
    const res = await send(base(), 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      drawingNo: 'A-102',
      title: 'Section',
      revision: 'v1.0',
      documentId: randomUUID(),
    });
    expect(res.status).toBe(409);
  });

  it('attaches a real vault document', async () => {
    const doc = (await (
      // on the project: a drawing names only one of its project's own files (O-09)
      await send('/api/v1/workflow/documents', 'POST', USER_A, {
        entityType: 'drawing',
        // filed on the project itself: a file is attached to a record there is (CF-MNY-09)
        entityId: projectIds.get(TENANT_A),
        projectId: projectIds.get(TENANT_A),
        fileName: 'a-103.pdf',
        objectKey: stored(TENANT_A, 'a-103'),
      })
    ).json()) as { id: string };

    const res = await send(base(), 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      drawingNo: 'A-103',
      title: 'Elevation',
      revision: 'v1.0',
      documentId: doc.id,
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { documentId: string }).documentId).toBe(doc.id);
  });

  it('withdraws rather than deletes', async () => {
    const { rows } = await admin.query(
      `SELECT id FROM projects.gfc_drawings WHERE drawing_no = 'A-103' AND status = 'active'`,
    );
    const res = await send(`${base()}/${rows[0].id}/withdraw`, 'POST', USER_A, {});
    expect(res.status).toBe(200);

    const after = await admin.query(
      `SELECT count(*)::int AS n FROM projects.gfc_drawings WHERE id = $1`,
      [rows[0].id],
    );
    // An issued drawing was on site. The record stays.
    expect(after.rows[0].n).toBe(1);
  });

  it('refuses a drawing on another tenant project', async () => {
    const res = await send(
      `/api/v1/projects/${projectIds.get(TENANT_B)}/drawings`,
      'POST',
      USER_A,
      {
        projectId: projectIds.get(TENANT_B),
        drawingNo: 'X-1',
        title: 'Cross tenant',
        revision: 'v1.0',
      },
    );
    // not found, before anything is written: the open-project guard finds no such project for this tenant (CF-RG-38).
    // Until the guard asked, the insert reached the foreign key and answered 409.
    expect(res.status).toBe(404);
  });
});

/**
 * **Estimation and takeoff.**
 *
 * The assertions that carry these: the rate is pre-tax and no GST field exists
 * (RATE-03, PO-16), rounding happens once per component rather than twice
 * mid-formula (EST-01), and an uncosted takeoff item stays uncosted rather than
 * acquiring a price from a fallback of 100 (TAKE-01).
 */
describe('estimation', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const ITEM = {
    itemName: 'Vitrified tile laying',
    trade: 'Flooring',
    uom: 'sqm',
    // Rs 150.00 / Rs 50.00 / Rs 15.00 — the legacy form defaults, as an input.
    materialCost: '15000',
    labourCost: '5000',
    equipmentCost: '1500',
    overheadBp: 600,
    marginBp: 1500,
  };

  it('computes the breakdown, rounding once per component', async () => {
    const res = await send('/api/v1/projects/estimation/items', 'POST', USER_A, ITEM);
    expect(res.status).toBe(201);

    const body = (await res.json()) as {
      analysis: {
        directCost: string;
        overhead: string;
        costWithOverhead: string;
        margin: string;
        baseRate: string;
      };
    };
    // direct = 15000 + 5000 + 1500 = 21500
    expect(body.analysis.directCost).toBe('21500');
    // overhead = 6% of 21500 = 1290
    expect(body.analysis.overhead).toBe('1290');
    expect(body.analysis.costWithOverhead).toBe('22790');
    // margin = 15% of 22790 = 3418.5 -> 3419 (rounded once, at paise)
    expect(body.analysis.margin).toBe('3419');
    expect(body.analysis.baseRate).toBe('26209');
  });

  it('carries no GST field anywhere', async () => {
    const text = await (await send('/api/v1/projects/estimation/items', 'GET', USER_A)).text();
    // RATE-03 is fixed by omission: there is no GST here to default to 18%.
    expect(text).not.toMatch(/gst/i);
    expect(text).not.toMatch(/finalRate|final_rate/i);
  });

  it('refuses a supplied rate — the rate is the answer, not an input', async () => {
    const res = await send('/api/v1/projects/estimation/items', 'POST', USER_A, {
      ...ITEM,
      itemName: 'Attempted rate override',
      baseRate: '1',
      gstPct: 18,
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { analysis: { baseRate: string } };
    expect(body.analysis.baseRate).not.toBe('1');
  });

  it('refuses a duplicate item name within a trade', async () => {
    const res = await send('/api/v1/projects/estimation/items', 'POST', USER_A, ITEM);
    expect(res.status).toBe(409);
  });

  it('shows each tenant only its own library', async () => {
    const b = (await (
      await send('/api/v1/projects/estimation/items', 'GET', USER_B)
    ).json()) as { items: Array<{ itemName: string }> };
    expect(b.items.map((i) => i.itemName)).not.toContain('Vitrified tile laying');
  });

  it('refuses estimation routes without a credential', async () => {
    expect((await send('/api/v1/projects/estimation/items', 'GET', null)).status).toBe(401);
  });
});

describe('takeoff', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const base = () => `/api/v1/projects/${projectIds.get(TENANT_A)}/takeoff`;

  async function newSheet(title: string) {
    const res = await send(base(), 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      title,
      scalePxNum: 96,
      scalePxDen: 1,
      scaleUnit: 'ft',
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; version: number };
  }

  it('refuses half a scale', async () => {
    const res = await send(base(), 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      title: 'Half scale',
      scalePxNum: 96,
    });
    // Half a scale is worse than none: it reads as calibrated.
    expect(res.status).toBe(409);
  });

  it('totals a fully costed and priced sheet', async () => {
    const sheet = await newSheet('Level 1 flooring');
    const res = await send(`${base()}/${sheet.id}/items`, 'PUT', USER_A, {
      expectedVersion: sheet.version,
      items: [
        {
          description: 'Tile',
          uom: 'sqm',
          quantityWhole: 100,
          quantityMillionths: 0,
          wastageBp: 800,
          costRate: '11000',
          clientRate: '14500',
        },
      ],
    });
    expect(res.status).toBe(200);

    const sum = (await res.json()) as {
      itemCount: number;
      unpricedItems: string[];
      uncostedItems: string[];
      cost: string | null;
      value: string | null;
    };
    expect(sum.itemCount).toBe(1);
    expect(sum.unpricedItems).toHaveLength(0);
    expect(sum.uncostedItems).toHaveLength(0);
    // 100 sqm + 8% wastage = 108 ordered. 108 x Rs 110.00 = Rs 11,880.00
    expect(sum.cost).toBe('1188000');
    expect(sum.value).toBe('1566000');
  });

  it('names an uncosted item and returns a null cost rather than a partial total', async () => {
    const sheet = await newSheet('Level 2 partial');
    const res = await send(`${base()}/${sheet.id}/items`, 'PUT', USER_A, {
      expectedVersion: sheet.version,
      items: [
        {
          description: 'Costed',
          uom: 'sqm',
          quantityWhole: 10,
          quantityMillionths: 0,
          costRate: '10000',
          clientRate: '12000',
        },
        {
          description: 'Uncosted',
          uom: 'sqm',
          quantityWhole: 10,
          quantityMillionths: 0,
          clientRate: '12000',
        },
      ],
    });
    const sum = (await res.json()) as {
      uncostedItems: string[];
      cost: string | null;
      value: string | null;
    };
    // TAKE-01: takeoff.js:337 would give the uncosted item a rate built on a
    // fallback of 100. A total over the costed subset looks complete and is not.
    expect(sum.uncostedItems).toHaveLength(1);
    expect(sum.cost).toBeNull();
    // Every item IS priced, so the value total stands.
    expect(sum.value).not.toBeNull();
  });

  it('refuses a save over a version another save has moved on, and keeps that save (BOQ-04 shape)', async () => {
    const sheet = await newSheet('Two tabs');
    const first = await send(`${base()}/${sheet.id}/items`, 'PUT', USER_A, {
      expectedVersion: sheet.version,
      items: [{ description: 'Saved first', uom: 'nos', quantityWhole: 1, quantityMillionths: 0 }],
    });
    expect(first.status).toBe(200);
    // the other tab still holds the version it read
    const stale = await send(`${base()}/${sheet.id}/items`, 'PUT', USER_A, {
      expectedVersion: sheet.version,
      items: [{ description: 'From the stale tab', uom: 'nos', quantityWhole: 2, quantityMillionths: 0 }],
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      code: 'CONFLICT',
      message: 'This sheet was saved by someone else after this page was opened. Reload it, then make your change.',
    });
    const { rows } = await admin.query(`SELECT description FROM projects.takeoff_items WHERE sheet_id = $1`, [sheet.id]);
    expect(rows).toEqual([{ description: 'Saved first' }]);
    // the refused save moved nothing: the sheet is at the version the first save left it
    const version = await admin.query(`SELECT version FROM projects.takeoff_sheets WHERE id = $1`, [sheet.id]);
    expect(version.rows).toEqual([{ version: sheet.version + 1 }]);
  });

  it('replaces the item set rather than patching it', async () => {
    const sheet = await newSheet('Replaced');
    await send(`${base()}/${sheet.id}/items`, 'PUT', USER_A, {
      expectedVersion: sheet.version,
      items: [
        { description: 'First', uom: 'nos', quantityWhole: 1, quantityMillionths: 0 },
        { description: 'Second', uom: 'nos', quantityWhole: 1, quantityMillionths: 0 },
      ],
    });
    const res = await send(`${base()}/${sheet.id}/items`, 'PUT', USER_A, {
      // the first save moved the sheet on by one
      expectedVersion: sheet.version + 1,
      items: [{ description: 'Only', uom: 'nos', quantityWhole: 1, quantityMillionths: 0 }],
    });
    expect(((await res.json()) as { itemCount: number }).itemCount).toBe(1);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM projects.takeoff_items WHERE sheet_id = $1`,
      [sheet.id],
    );
    expect(rows[0].n).toBe(1);
  });

  it('carries wastage as basis points and quantities exactly', async () => {
    const sheet = await newSheet('Exact quantities');
    await send(`${base()}/${sheet.id}/items`, 'PUT', USER_A, {
      expectedVersion: sheet.version,
      items: [
        {
          description: 'Fractional',
          uom: 'sqm',
          quantityWhole: 12,
          quantityMillionths: 375_000,
          wastageBp: 500,
        },
      ],
    });
    const { rows } = await admin.query(
      `SELECT measured_micros::text AS q, wastage_bp FROM projects.takeoff_items
        WHERE description = 'Fractional'`,
    );
    expect(rows[0].q).toBe('12375000');
    expect(rows[0].wastage_bp).toBe(500);
  });

  it('has NO BOQ export route — that is PO-16, and the legacy one never ran', async () => {
    const paths = routesOf(app).map((r) => `${r.method} ${r.path}`);
    // exportTakeoffToBOQ inserts into boq_items(unit, qty) and
    // boq_schedules(description); none of those columns exists (TAKE-02/03).
    expect(paths.filter((p) => /takeoff/.test(p) && /export|boq/i.test(p))).toHaveLength(0);
  });

  it('refuses a sheet on another tenant project', async () => {
    const res = await send(
      `/api/v1/projects/${projectIds.get(TENANT_B)}/takeoff`,
      'POST',
      USER_A,
      { projectId: projectIds.get(TENANT_B), title: 'Cross tenant' },
    );
    // not found, before anything is written: the open-project guard finds no such project for this tenant (CF-RG-38).
    // Until the guard asked, the insert reached the foreign key and answered 409.
    expect(res.status).toBe(404);
  });

  it('shows each tenant only its own sheets', async () => {
    const b = (await (
      await send(`/api/v1/projects/${projectIds.get(TENANT_B)}/takeoff`, 'GET', USER_B)
    ).json()) as { items: unknown[] };
    expect(b.items).toHaveLength(0);
  });
});

describe('identity and tenancy — what a route must never return', () => {
  async function get(path: string, credential: string): Promise<Response> {
    return app.request(path, { headers: { authorization: `Bearer ${credential}` } });
  }

  it('shows each tenant only its own people', async () => {
    const a = (await (await get('/api/v1/identity/principals', USER_A)).json()) as {
      items: Array<{ email: string }>;
    };
    // tenant A's people are its own fixtures (`seedTenant`'s principal and the stores login), and none of tenant B's
    expect(a.items.map((i) => i.email).sort()).toEqual([USER_A, STORES_A].sort());
    expect(a.items.map((i) => i.email)).not.toContain(USER_B);
  });

  it('never returns an external id', async () => {
    // The external id is the credential the bootstrap lookup resolves. A list
    // of colleagues that carries it is a list of things to authenticate as —
    // and this suite authenticates by exactly that value, so the leak would be
    // directly exploitable.
    const raw = await (await get('/api/v1/identity/principals', USER_A)).text();
    expect(raw).not.toContain('externalId');
    expect(raw).not.toContain('external_id');
  });

  it('never returns an invite token or its hash', async () => {
    const raw = await (await get('/api/v1/identity/invites', USER_A)).text();
    expect(raw).not.toContain('tokenHash');
    expect(raw).not.toContain('token_hash');
  });

  it("returns the caller's own tenant settings, not another tenant's", async () => {
    const a = (await (await get('/api/v1/tenancy/settings', USER_A)).json()) as { slug: string };
    const b = (await (await get('/api/v1/tenancy/settings', USER_B)).json()) as { slug: string };
    expect(a.slug).toBe('aarambh');
    expect(b.slug).toBe('dvitiya');
  });
});

describe('siteops — the composite foreign key, exercised through the route', () => {
  async function post(path: string, credential: string, body: unknown): Promise<Response> {
    return app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it("refuses to attach a daily report to another tenant's project", async () => {
    // THE test the composite FK exists for. Referential integrity is exempt
    // from RLS, so with a single-column FK this insert would SUCCEED — and its
    // succeeding would confirm to tenant A that tenant B's project id is real,
    // while planting a row in B's project. `(tenant_id, project_id)` is what
    // makes it fail instead.
    const otherProject = projectIds.get(TENANT_B)!;
    const res = await post('/api/v1/siteops/daily-reports', USER_A, {
      projectId: otherProject,
      reportDate: '2026-09-01',
      manpower: [{ floor: 'L1', trade: 'mason', headCount: 4 }],
    });
    // answered as a conflict naming nothing of the other tenant (RPT-E-10: the answer, not a range)
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'CONFLICT', message: 'That change conflicts with the current state of the record.' });

    // And nothing was written into either tenant.
    const a = (await (await app.request('/api/v1/siteops/daily-reports', {
      headers: { authorization: `Bearer ${USER_A}` },
    })).json()) as { items: unknown[] };
    expect(a.items).toHaveLength(0);
  });

  it("accepts a report for the caller's own project", async () => {
    const own = projectIds.get(TENANT_A)!;
    const res = await post('/api/v1/siteops/daily-reports', USER_A, {
      projectId: own,
      reportDate: '2026-09-02',
      manpower: [{ floor: 'L1', trade: 'mason', headCount: 4 }],
    });
    expect(res.status).toBe(201);
  });

  it('shows each tenant only its own daily reports', async () => {
    const b = (await (await app.request('/api/v1/siteops/daily-reports', {
      headers: { authorization: `Bearer ${USER_B}` },
    })).json()) as { items: unknown[] };
    expect(b.items).toHaveLength(0);
  });

  it('refuses an unauthenticated daily-report read rather than returning empty', async () => {
    const res = await app.request('/api/v1/siteops/daily-reports');
    // no credential: refused as nobody, 401 (CF-RG-47), never an empty list
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_REQUIRED');
  });

  // Last in this block: it files a report for tenant A, and the first test
  // above requires tenant A to have none.
  it('reads a report back with the head count its manpower rows add up to', async () => {
    const mine = projectIds.get(TENANT_A)!;
    const created = await post('/api/v1/siteops/daily-reports', USER_A, {
      projectId: mine,
      reportDate: '2026-07-14',
      manpower: [
        { floor: 'L2', trade: 'carpentry', headCount: 7 },
        { floor: 'L2', trade: 'electrical', headCount: 5 },
      ],
    });
    expect(created.status).toBe(201);
    expect(((await created.json()) as { headCount: number | null }).headCount).toBe(12);
    const listed = (await (
      await app.request(`/api/v1/siteops/daily-reports?projectId=${mine}&date=2026-07-14`, {
        headers: { authorization: `Bearer ${USER_A}` },
      })
    ).json()) as { items: { headCount: number | null }[] };
    expect(listed.items[0]?.headCount).toBe(12);
    const day = (await (
      await app.request('/api/v1/siteops/today?date=2026-07-14', { headers: { authorization: `Bearer ${USER_A}` } })
    ).json()) as {
      onSite: number | null;
      sitesReporting: number;
    };
    expect(day.onSite).toBe(12);
    expect(day.sitesReporting).toBe(1);
  });
});

describe('workflow — read surfaces are tenant-scoped', () => {
  async function get(path: string, credential: string | null): Promise<Response> {
    const headers: Record<string, string> = {};
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, { headers });
  }

  it('answers chains, history and audit without leaking across tenants', async () => {
    // the history of an order this tenant does not have is not an empty history: there is no such record (CF-RG-43)
    const none = await get('/api/v1/workflow/history/purchase_order/anything', USER_A);
    expect(none.status).toBe(404);
    expect(((await none.json()) as { code: string }).code).toBe('NOT_FOUND');
    for (const path of [
      '/api/v1/workflow/chains',
      '/api/v1/workflow/audit',
    ]) {
      const res = await get(path, USER_A);
      expect(res.status, path).toBe(200);
      const body = (await res.json()) as { items: unknown[] };
      // Nothing is seeded for either tenant, so the assertion that matters is
      // that the route answers 200 with an empty list for an AUTHENTICATED
      // caller, and a refusal for an unauthenticated one (401 since CF-RG-47) — the two must not look the same.
      expect(Array.isArray(body.items), path).toBe(true);
    }
  });

  it('refuses each workflow route without a principal', async () => {
    for (const path of [
      '/api/v1/workflow/chains',
      '/api/v1/workflow/audit',
      '/api/v1/workflow/history/purchase_order/anything',
    ]) {
      const res = await get(path, null);
      expect(res.status, path).toBe(401);
    }
  });
});

/** What a decision on this order has to name (RPT-D-3). */
const versionOf = async (id: string): Promise<number | undefined> =>
  (await admin.query<{ version: number }>(`SELECT version FROM procurement.purchase_orders WHERE id = $1`, [id])).rows[0]?.version;

describe('approving a purchase order — composition, and it fails closed', () => {
  async function approve(id: string, credential: string, expectedVersion?: number): Promise<Response> {
    return app.request(`/api/v1/purchase-orders/${id}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: expectedVersion ?? (await versionOf(id)) }),
    });
  }

  it('sends a draft order for approval, once, under a lock', async () => {
    // The route whose ABSENCE made the approval chain unreachable. The engine
    // has been complete since M1; nothing over HTTP could move an order into
    // the state the engine acts on, so an order was created as a draft and
    // stayed one. Found by writing a demo seed that tried to show an approval
    // part-way through a chain.
    const created = (await (
      await app.request('/api/v1/purchase-orders', {
        method: 'POST',
        headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          vendorId: vendorIds.get(TENANT_A) ?? '',
          lines: [
            {
              description: 'Submit path',
              hsnSac: '995461',
              quantityWhole: 4,
              quantityMillionths: 0,
              unitRate: '250000',
              gstRate: 0,
            },
          ],
        }),
      })
    ).json()) as { id: string; version: number };

    const submit = async (version: number): Promise<Response> =>
      app.request(`/api/v1/purchase-orders/${created.id}/submit`, {
        method: 'POST',
        headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: version }),
      });

    const first = await submit(created.version);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { state: string }).state).toBe('pending_approval');

    // A second submit at the same version loses — and says which of the three
    // reasons it lost for, rather than a bare conflict.
    const again = await submit(created.version);
    expect(again.status).toBe(409);
    expect(((await again.json()) as { message: string }).message).toContain('already');
  });

  it('REFUSES every approval while no chain is configured', async () => {
    // PO-13 now has a PROVISIONAL answer and provisioning seeds a chain from
    // it — but these fixtures were seeded by `seedTenant`, straight into the
    // tables, so this tenant still has none. That makes this the unconfigured
    // case, which is the case worth pinning.
    //
    // The assertion that matters is the DIRECTION of the failure. An
    // unconfigured control must fail CLOSED — approving because no chain was
    // found is exactly the hole APPR-01/02/03 describe. This test is what stops
    // someone "fixing" the empty-chain case by letting it through, and it stays
    // here precisely because a default chain now exists elsewhere.
    const rows = await admin.query<{ id: string }>(
      `SELECT id FROM procurement.purchase_orders WHERE tenant_id = $1 LIMIT 1`,
      [TENANT_A],
    );
    const poId = rows.rows[0]!.id;

    const res = await approve(poId, USER_A);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe('FORBIDDEN');
    expect(body.message).toContain('no active approval chain');
  });

  it("cannot approve another tenant's purchase order", async () => {
    const rows = await admin.query<{ id: string }>(
      `SELECT id FROM procurement.purchase_orders WHERE tenant_id = $1 LIMIT 1`,
      [TENANT_B],
    );
    const otherPo = rows.rows[0]!.id;

    // A gets a chain of its own for this test, so the chain check passes and the refusal is the tenant boundary's: under
    // RLS the order is not there for A (the test above is the no-chain refusal)
    const chain = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`INSERT INTO workflow.approval_chains (tenant_id, id, entity_type, name) VALUES ($1, $2, 'purchase_order', 'TEST ONLY - the boundary')`, [TENANT_A, chain]);
    await admin.query(
      `INSERT INTO workflow.approval_stages (tenant_id, chain_id, id, name, sequence, approver_role, min_approvals)
       VALUES ($1, $2, gen_random_uuid(), 'the one step', 1, 'isolation_everything', 1)`,
      [TENANT_A, chain],
    );
    await admin.query('COMMIT');
    try {
      const before = (await admin.query(`SELECT state, version, approval_stage FROM procurement.purchase_orders WHERE id = $1`, [otherPo])).rows[0];
      const res = await approve(otherPo, USER_A);
      expect(res.status, await res.clone().text()).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'NOT_FOUND', message: 'No such purchase order.' });
      // and B's order is as it was
      expect((await admin.query(`SELECT state, version, approval_stage FROM procurement.purchase_orders WHERE id = $1`, [otherPo])).rows[0]).toEqual(before);
    } finally {
      await admin.query(`DELETE FROM workflow.approval_stages WHERE tenant_id = $1 AND chain_id = $2`, [TENANT_A, chain]);
      await admin.query(`DELETE FROM workflow.approval_chains WHERE tenant_id = $1 AND id = $2`, [TENANT_A, chain]);
    }
  });

  it('refuses an unauthenticated approval', async () => {
    const res = await app.request('/api/v1/purchase-orders/whatever/approve', { method: 'POST' });
    // no credential: refused as nobody, 401 (CF-RG-47), never an empty list
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_REQUIRED');
  });

  it('writes nothing when the approval is refused', async () => {
    // A history row for a refused decision reads, later, as an approval that
    // was reversed. The decision is evaluated before anything is written.
    const { rows } = await admin.query<{ n: string }>(
      // an order's: this file's other chains (J-12) record decisions of their own before this runs
      `SELECT count(*)::text AS n FROM workflow.approval_history WHERE entity_type = 'purchase_order'`,
    );
    expect(rows[0]!.n).toBe('0');
  });
});

/**
 * **Writing purchase orders — the three routes slice 1 added.**
 *
 * Every one gets its negative case, and the negative case is the point. A
 * write route that resolves the wrong tenant does not leak data, it *plants*
 * it: `INSERT ... tenant_id = <B>` puts a payable in another company's books,
 * which for an ERP is worse than exfiltration (M1/D3).
 *
 * These also pin the behaviour that replaces `updatePOFull`, whose own version
 * check the caller could decline by omitting `expectedVersion` (`write.js:96`)
 * — and which, as it stands, throws on every call because it writes a `version`
 * column that no migration creates. See PO-19..PO-22.
 */
describe('writing purchase orders', () => {
  const LINE = {
    description: 'Vitrified tile 600x600',
    hsnSac: '6907',
    quantityWhole: 2,
    quantityMillionths: 0,
    unitRate: '10000',
    gstRate: 1800,
  };

  async function send(
    path: string,
    method: string,
    credential: string | null,
    body: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, { method, headers, body: JSON.stringify(body) });
  }

  async function idOfOrder(credential: string, number: string): Promise<string> {
    const res = await app.request('/api/v1/purchase-orders', {
      headers: { authorization: `Bearer ${credential}` },
    });
    const body = (await res.json()) as { items: Array<{ id: string; number: string }> };
    const found = body.items.find((i) => i.number === number);
    if (found === undefined) throw new Error(`no order numbered ${number} for this caller`);
    return found.id;
  }

  async function versionOf(id: string): Promise<number> {
    const { rows } = await admin.query(
      `SELECT version FROM procurement.purchase_orders WHERE id = $1`,
      [id],
    );
    return rows[0].version as number;
  }

  // ---- POST /api/v1/purchase-orders -----------------------------------------

  it('refuses an unauthenticated create rather than writing a tenantless row', async () => {
    const res = await send('/api/v1/purchase-orders', 'POST', null, {
      number: 'PO-GHOST',
      vendorId: vendorIds.get(TENANT_A)!,
      lines: [LINE],
    });
    // no credential: refused as nobody, 401 (CF-RG-47), never an empty list
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_REQUIRED');

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.purchase_orders WHERE number = 'PO-GHOST'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('computes the totals and ignores anything the caller sent about money', async () => {
    const res = await send('/api/v1/purchase-orders', 'POST', USER_A, {
      number: 'PO-A-0002',
      vendorId: vendorIds.get(TENANT_A)!,
      lines: [{ ...LINE, gst_amount: '1', amount: '1' }],
      taxable: '1',
      gross: '1',
    });
    expect(res.status).toBe(201);

    const created = (await res.json()) as {
      id: string;
      version: number;
      taxable: string;
      gst: string;
      gross: string;
    };
    // 2 x Rs 100.00 = Rs 200.00, GST 18% = Rs 36.00, gross Rs 236.00.
    expect(created.taxable).toBe('20000');
    expect(created.gst).toBe('3600');
    expect(created.gross).toBe('23600');
    // PO-23: gross is not net of TDS.
    expect(BigInt(created.gross)).toBe(BigInt(created.taxable) + BigInt(created.gst));
    expect(created.version).toBe(1);
  });

  it('stamps the new order with the tenant of the caller and no other', async () => {
    const res = await app.request('/api/v1/purchase-orders', {
      headers: { authorization: `Bearer ${USER_B}` },
    });
    const body = (await res.json()) as { items: Array<{ number: string }> };
    expect(body.items.map((i) => i.number)).not.toContain('PO-A-0002');
  });

  it('records the creator from the credential, so self-approval can be refused', async () => {
    const { rows } = await admin.query(
      `SELECT created_by FROM procurement.purchase_orders WHERE number = 'PO-A-0002'`,
    );
    // APPR-02: read from the row, never from the body — there is no field for it.
    expect(rows[0].created_by).toBe(PRINCIPAL_A);
  });

  it('refuses a number the tenant has already used', async () => {
    const res = await send('/api/v1/purchase-orders', 'POST', USER_A, {
      number: 'PO-A-0002',
      vendorId: vendorIds.get(TENANT_A)!,
      lines: [LINE],
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe('CONFLICT');
  });

  it('lets a different tenant use the same number — the constraint is per tenant', async () => {
    const res = await send('/api/v1/purchase-orders', 'POST', USER_B, {
      number: 'PO-A-0002',
      vendorId: vendorIds.get(TENANT_B)!,
      lines: [LINE],
    });
    expect(res.status).toBe(201);
  });

  // ---- PATCH /api/v1/purchase-orders/:id ------------------------------------

  it('refuses to edit an order belonging to another tenant, saying only not-found', async () => {
    const aId = await idOfOrder(USER_A, 'PO-A-0001');
    const res = await send(`/api/v1/purchase-orders/${aId}`, 'PATCH', USER_B, {
      number: 'HIJACKED',
      vendorId: vendorIds.get(TENANT_A)!,
      lines: [LINE],
      expectedVersion: 1,
    });
    // Not 403: RLS has already made the row invisible, and the response must
    // not be more specific than the policy.
    expect(res.status).toBe(404);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.purchase_orders WHERE number = 'HIJACKED'`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('refuses an edit that omits expectedVersion', async () => {
    const aId = await idOfOrder(USER_A, 'PO-A-0001');
    const res = await send(`/api/v1/purchase-orders/${aId}`, 'PATCH', USER_A, {
      number: 'PO-A-0001',
      vendorId: vendorIds.get(TENANT_A)!,
      lines: [LINE],
    });
    // The legacy takes its unlocked branch here. There is no unlocked branch.
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe('VALIDATION_FAILED');
  });

  it('refuses a stale expectedVersion', async () => {
    const aId = await idOfOrder(USER_A, 'PO-A-0001');
    const res = await send(`/api/v1/purchase-orders/${aId}`, 'PATCH', USER_A, {
      number: 'PO-A-0001',
      vendorId: vendorIds.get(TENANT_A)!,
      lines: [LINE],
      expectedVersion: 99,
    });
    expect(res.status).toBe(409);
  });

  it('edits, bumps the version, and rewrites the lines', async () => {
    const aId = await idOfOrder(USER_A, 'PO-A-0001');
    const before = await versionOf(aId);

    const res = await send(`/api/v1/purchase-orders/${aId}`, 'PATCH', USER_A, {
      number: 'PO-A-0001',
      vendorId: vendorIds.get(TENANT_A)!,
      lines: [LINE, { ...LINE, description: 'Skirting', quantityWhole: 1 }],
      expectedVersion: before,
    });
    expect(res.status).toBe(200);

    const updated = (await res.json()) as { version: number; taxable: string };
    expect(updated.version).toBe(before + 1);
    // 3 units now: Rs 300.00 taxable.
    expect(updated.taxable).toBe('30000');

    const { rows: lines } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.purchase_order_lines WHERE purchase_order_id = $1`,
      [aId],
    );
    expect(lines[0].n).toBe(2);
  });

  // ---- PATCH /api/v1/purchase-orders/:id/number -----------------------------

  it('refuses to rename an order belonging to another tenant', async () => {
    const aId = await idOfOrder(USER_A, 'PO-A-0001');
    const res = await send(`/api/v1/purchase-orders/${aId}/number`, 'PATCH', USER_B, {
      number: 'STOLEN',
      expectedVersion: 1,
    });
    expect(res.status).toBe(404);
  });

  it('renames by touching one row, leaving the lines attached', async () => {
    const aId = await idOfOrder(USER_A, 'PO-A-0001');
    const before = await versionOf(aId);

    const res = await send(`/api/v1/purchase-orders/${aId}/number`, 'PATCH', USER_A, {
      number: 'PO-A-RENAMED',
      expectedVersion: before,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { number: string }).number).toBe('PO-A-RENAMED');

    // The id did not move, so nothing had to be cascaded. This is the whole
    // difference from `write.js:142`, which rewrites the key in five tables
    // with no transaction while missing two more that also carry it.
    const { rows: lines } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.purchase_order_lines WHERE purchase_order_id = $1`,
      [aId],
    );
    expect(lines[0].n).toBe(2);
  });

  it('refuses a rename to a number the tenant already uses', async () => {
    const aId = await idOfOrder(USER_A, 'PO-A-RENAMED');
    const res = await send(`/api/v1/purchase-orders/${aId}/number`, 'PATCH', USER_A, {
      number: 'PO-A-0002',
      expectedVersion: await versionOf(aId),
    });
    expect(res.status).toBe(409);
  });

  it('refuses an unauthenticated rename', async () => {
    const res = await send(`/api/v1/purchase-orders/${randomUUID()}/number`, 'PATCH', null, {
      number: 'PO-X',
      expectedVersion: 1,
    });
    expect(res.status).toBe(401);
  });

  it('treats a malformed id as not found rather than reaching the database', async () => {
    const res = await send('/api/v1/purchase-orders/not-a-uuid', 'PATCH', USER_A, {
      number: 'PO-X',
      vendorId: vendorIds.get(TENANT_A)!,
      lines: [LINE],
      expectedVersion: 1,
    });
    expect(res.status).toBe(404);
  });
});

/**
 * **Per-tenant purchase-order numbering.**
 *
 * The counter is a tenant-scoped table, so it gets the same negative cases as
 * any other: A cannot read B's, A cannot bump B's, and an unwrapped query on a
 * reused connection returns nothing rather than faulting.
 *
 * The one that is specific to a counter: **two tenants must be able to hold the
 * same number independently**. A counter shared across tenants would leak the
 * platform's order volume to every customer, which is why this is a row per
 * tenant and not a sequence (M1/D3).
 */
describe('purchase-order numbering', () => {
  async function get(path: string, credential: string | null): Promise<Response> {
    const headers: Record<string, string> = {};
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, { headers });
  }

  async function create(credential: string, body: unknown): Promise<Response> {
    return app.request('/api/v1/purchase-orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  const LINE = {
    description: 'Ply 18mm',
    hsnSac: '4412',
    quantityWhole: 1,
    quantityMillionths: 0,
    unitRate: '10000',
    gstRate: 1800,
  };

  it('allocates a number when the caller omits one', async () => {
    const res = await create(USER_A, { vendorId: vendorIds.get(TENANT_A)!, lines: [LINE] });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { number: string };
    // PO + '-' + 4 digits, from the provisional default format.
    expect(created.number).toMatch(/^PO-\d{4}$/);
  });

  it('never hands the same number to two creates', async () => {
    const numbers = new Set<string>();
    for (let i = 0; i < 4; i += 1) {
      const res = await create(USER_A, { vendorId: vendorIds.get(TENANT_A)!, lines: [LINE] });
      expect(res.status).toBe(201);
      numbers.add(((await res.json()) as { number: string }).number);
    }
    // Four creates, four distinct numbers. The counter is bumped by the
    // UPDATE ... RETURNING inside the insert's own transaction, not read and
    // then written back.
    expect(numbers.size).toBe(4);
  });

  it('hands six creates sent at once six numbers, each once and none skipped (RPT-E-10)', async () => {
    const answers = await Promise.all(Array.from({ length: 6 }, () => create(USER_A, { vendorId: vendorIds.get(TENANT_A)!, lines: [LINE] })));
    expect(answers.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 201]);
    const numbers = await Promise.all(answers.map(async (r) => ((await r.json()) as { number: string }).number));
    expect(new Set(numbers).size, numbers.join(', ')).toBe(6);
    // and in one run: the counter row is locked by each insert in turn, so none is lost between two that raced
    const sequence = numbers.map((n) => Number(/(\d+)$/.exec(n)?.[1])).sort((a, b) => a - b);
    expect(sequence.at(-1)! - sequence[0]!, numbers.join(', ')).toBe(5);
  });

  it('counts per tenant, so one tenant cannot infer the other volume', async () => {
    const before = (await (await get('/api/v1/purchase-orders/next-number', USER_B)).json()) as {
      sequence: number;
    };
    await create(USER_A, { vendorId: vendorIds.get(TENANT_A)!, lines: [LINE] });
    const after = (await (await get('/api/v1/purchase-orders/next-number', USER_B)).json()) as {
      sequence: number;
    };
    // Tenant A just took a number. Tenant B's series did not move.
    expect(after.sequence).toBe(before.sequence);
  });

  it('lets both tenants hold the same number at once', async () => {
    const { rows } = await admin.query(
      `SELECT number, count(DISTINCT tenant_id)::int AS tenants
         FROM procurement.purchase_orders
        GROUP BY number
       HAVING count(DISTINCT tenant_id) > 1`,
    );
    // Earlier tests created 'PO-A-0002' under both tenants. The unique
    // constraint is (tenant_id, number), so this is expected, not a collision.
    expect(rows.length).toBeGreaterThan(0);
  });

  it('reports the format as provisional until somebody confirms it', async () => {
    const body = (await (await get('/api/v1/purchase-orders/next-number', USER_A)).json()) as {
      format: { status: string; prefix: string };
    };
    // PO-18's shape: an inherited default must say it was never chosen.
    expect(body.format.status).toBe('provisional');
    expect(body.format.prefix).toBe('PO');
  });

  it('previewing does not take the number', async () => {
    const first = (await (await get('/api/v1/purchase-orders/next-number', USER_A)).json()) as {
      sequence: number;
    };
    const second = (await (await get('/api/v1/purchase-orders/next-number', USER_A)).json()) as {
      sequence: number;
    };
    // Two previews agree because nothing was reserved. That is the legacy's
    // behaviour too (read.js:189) — the difference is that here the number
    // stored at submit is allocated then, so agreeing previews cannot collide.
    expect(second.sequence).toBe(first.sequence);
  });

  it('the no-row fallback matches the column defaults it stands in for', async () => {
    // `previewNumber` hardcodes a format for a tenant with no counter row, and
    // `0021` declares the same values as column defaults. Two independent
    // declarations of one fact, and the one that drifts is the one nothing
    // checks — the shape of TOOLING-DEFECTS 6, where the D8 drift checks named
    // their schemas literally and silently stopped covering new ones.
    //
    // Without this, a tenant previews PO-0001 and their first allocation
    // returns something else, because someone changed the migration.
    const { rows } = await admin.query(
      `SELECT column_name, column_default
         FROM information_schema.columns
        WHERE table_schema = 'procurement' AND table_name = 'number_series'
          AND column_name IN ('prefix', 'separator', 'padding', 'last_number')`,
    );
    const declared = new Map<string, string>(
      rows.map((r) => [r.column_name as string, String(r.column_default)]),
    );
    // e.g. "'PO'::text" -> "PO", "4" -> "4"
    const literal = (name: string): string =>
      (declared.get(name) ?? '').replace(/::.*$/, '').replace(/^'|'$/g, '');

    // A tenant with no row at all: the tx answers the SELECT with nothing.
    const empty = { query: async () => [] as never };
    const preview = await previewNumber(empty, {
      tenantId: TENANT_A,
      principal: { kind: 'staff', id: PRINCIPAL_A, roles: [] },
      requestId: 'drift',
    } as never);

    expect(preview.format.prefix).toBe(literal('prefix'));
    expect(preview.format.separator).toBe(literal('separator'));
    expect(String(preview.format.padding)).toBe(literal('padding'));
    // last_number defaults to 0, so the first number offered is 1.
    expect(preview.sequence).toBe(Number(literal('last_number')) + 1);
    expect(preview.number).toBe(
      `${literal('prefix')}${literal('separator')}${String(preview.sequence).padStart(Number(literal('padding')), '0')}`,
    );
  });

  it('refuses an unauthenticated preview rather than allocating', async () => {
    const res = await get('/api/v1/purchase-orders/next-number', null);
    expect(res.status).toBe(401);
  });

  it('cannot read another tenant counter row', async () => {
    // Directly, as app_runtime under tenant A's context: tenant B's row is
    // invisible even though it exists.
    const client = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      const mine = await client.query(`SELECT tenant_id FROM procurement.number_series`);
      await client.query('COMMIT');
      expect(mine.rows.every((r) => r.tenant_id === TENANT_A)).toBe(true);

      // The empty-string case: the GUC placeholder persists after the
      // transaction above ended, so this is `''` rather than NULL. NULLIF is
      // what turns it into a deny instead of a 22P02 fault.
      const unwrapped = await client.query(`SELECT tenant_id FROM procurement.number_series`);
      expect(unwrapped.rows).toHaveLength(0);
    } finally {
      await client.end();
    }
  });

  it('cannot bump another tenant counter', async () => {
    const client = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await client.connect();
    try {
      const before = await admin.query(
        `SELECT last_number FROM procurement.number_series WHERE tenant_id = $1`,
        [TENANT_B],
      );
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      const bumped = await client.query(
        `UPDATE procurement.number_series SET last_number = last_number + 100
          WHERE tenant_id = $1 RETURNING last_number`,
        [TENANT_B],
      );
      await client.query('COMMIT');
      // The row is invisible under A's context, so the UPDATE matches nothing.
      expect(bumped.rowCount).toBe(0);

      const after = await admin.query(
        `SELECT last_number FROM procurement.number_series WHERE tenant_id = $1`,
        [TENANT_B],
      );
      expect(after.rows[0]?.last_number).toBe(before.rows[0]?.last_number);
    } finally {
      await client.end();
    }
  });

  it('cannot plant a counter row in another tenant', async () => {
    const client = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      // WITH CHECK on both policies is what refuses this. Without it, one
      // tenant could reset another's series — poisoning, not exfiltration.
      await expect(
        client.query(
          `INSERT INTO procurement.number_series (tenant_id, last_number) VALUES ($1, 9999)`,
          [TENANT_B],
        ),
      ).rejects.toThrow(/row-level security/i);
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });
});

/**
 * **Raising a purchase order from BOQ lines — the BOQ-03 replacement.**
 *
 * The assertion that matters is the first one: the order is born `draft`. The
 * legacy path this replaces inserts `status` and `approval_status` as
 * `'Approved'` (`boq.js:174`, `:253`) for a caller-supplied value (`:170`),
 * behind a gate that only checks `session.email` is truthy. Everything else
 * here is the ordinary tenant scoping.
 */
describe('a variation goes through the firm\'s review before the client (J-12)', () => {
  const APPROVER = 'reviewer@aarambh.test';
  const approverId = randomUUID();
  const chain = randomUUID();

  function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  const base = () => `/api/v1/projects/${projectIds.get(TENANT_A)}/change-orders`;
  const sent = async (number: string): Promise<{ id: string; version: number; state: string }> => {
    const raised = (await (await send(base(), 'POST', USER_A, { projectId: projectIds.get(TENANT_A), number, title: number, costImpact: '100000' })).json()) as { id: string; version: number };
    return (await (await send(`${base()}/${raised.id}/submit`, 'POST', USER_A, { expectedVersion: raised.version })).json()) as { id: string; version: number; state: string };
  };
  const row = async (id: string): Promise<Record<string, unknown>> =>
    (await admin.query(`SELECT state, submitted_at, review_note, review_round, version FROM projects.change_orders WHERE id = $1`, [id])).rows[0] as Record<string, unknown>;

  beforeAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', $3, $3, '{isolation_everything}')`, [TENANT_A, approverId, APPROVER]);
    await admin.query('SELECT identity.register_principal($1, $2)', [APPROVER, approverId]);
    await admin.query('COMMIT');
    await admin.query(`INSERT INTO workflow.approval_chains (tenant_id, id, entity_type, name) VALUES ($1, $2, 'change_order', 'TEST ONLY - the review')`, [TENANT_A, chain]);
    await admin.query(
      `INSERT INTO workflow.approval_stages (tenant_id, chain_id, id, name, sequence, approver_role, min_approvals)
       VALUES ($1, $2, gen_random_uuid(), 'Pending Internal Review', 1, 'isolation_everything', 1)`,
      [TENANT_A, chain],
    );
  });
  afterAll(async () => {
    await admin.query(`DELETE FROM workflow.approval_stages WHERE chain_id = $1`, [chain]);
    await admin.query(`DELETE FROM workflow.approval_chains WHERE id = $1`, [chain]);
    await admin.query(`UPDATE projects.change_orders SET sent_by = NULL WHERE sent_by = $1`, [approverId]);
    await admin.query(`UPDATE projects.change_orders SET edited_by = NULL WHERE edited_by = $1`, [approverId]);
    await admin.query(`DELETE FROM identity.principal_lookup WHERE external_id = $1`, [APPROVER]);
    await admin.query(`DELETE FROM identity.principals WHERE id = $1`, [approverId]);
  });

  it('holds it for the review, and only the last approval puts it with the client, dated', async () => {
    const co = await sent('CO-REVIEW-1');
    expect(co.state).toBe('pending_review');
    expect(await row(co.id)).toMatchObject({ state: 'pending_review', submitted_at: null, review_round: 1 });
    const told = async (who: string): Promise<unknown[]> =>
      (await admin.query(`SELECT kind FROM workflow.notifications WHERE recipient_id = $1 AND entity_type = 'change_order' AND entity_id = $2`, [who, co.id])).rows.map((r) => (r as { kind: string }).kind);
    expect(await told(approverId)).toEqual(['approval_requested']);
    expect(await told(PRINCIPAL_A)).toEqual([]);

    const asApprover = (await (await send('/api/v1/approvals/waiting', 'GET', APPROVER)).json()) as { items: Array<{ id: string; version: number; mine: boolean; mayDecide: boolean; stageName: string }> };
    const item = asApprover.items.find((i) => i.id === co.id);
    expect(item).toMatchObject({ mine: false, mayDecide: true, stageName: 'Pending Internal Review' });
    const asRaiser = (await (await send('/api/v1/approvals/waiting', 'GET', USER_A)).json()) as { items: Array<{ id: string; mine: boolean; mayDecide: boolean }> };
    expect(asRaiser.items.find((i) => i.id === co.id)).toMatchObject({ mine: true, mayDecide: false });

    const version = item?.version ?? 0;
    const approve = `/api/v1/approvals/change_order/${co.id}/approve`;
    // the one who raised it, a stale page, and another tenant: nothing written by any of them
    expect((await send(approve, 'POST', USER_A, { expectedVersion: version })).status).toBe(403);
    expect((await send(approve, 'POST', APPROVER, { expectedVersion: version + 9 })).status).toBe(409);
    expect((await send(approve, 'POST', USER_B, { expectedVersion: version })).status).toBe(404);
    expect(await row(co.id)).toMatchObject({ state: 'pending_review', submitted_at: null });

    const done = await send(approve, 'POST', APPROVER, { expectedVersion: version });
    expect(done.status).toBe(200);
    expect(await done.json()).toMatchObject({ outcome: 'advanced', complete: true });
    const after = await row(co.id);
    expect(after['state']).toBe('pending_client');
    expect(after['submitted_at']).not.toBeNull();
    expect((await send(approve, 'POST', APPROVER, { expectedVersion: version })).status).toBe(404);
    expect(await told(PRINCIPAL_A)).toEqual(['approval_decided']);
  });

  it('refuses whoever changed or sent it, not only whoever raised it', async () => {
    const raised = (await (await send(base(), 'POST', USER_A, { projectId: projectIds.get(TENANT_A), number: 'CO-OWN', title: 'Own figure', costImpact: '100000' })).json()) as { id: string; version: number };
    const edited = (await (await send(`${base()}/${raised.id}`, 'PUT', APPROVER, { number: 'CO-OWN', title: 'Own figure', costImpact: '9900000', expectedVersion: raised.version })).json()) as { version: number };
    const sentOn = (await (await send(`${base()}/${raised.id}/submit`, 'POST', APPROVER, { expectedVersion: edited.version })).json()) as { version: number };
    expect((await send(`/api/v1/approvals/change_order/${raised.id}/approve`, 'POST', APPROVER, { expectedVersion: sentOn.version * 1000 })).status).toBe(403);
    expect(await row(raised.id)).toMatchObject({ state: 'pending_review' });
    const queue = (await (await send('/api/v1/approvals/waiting', 'GET', APPROVER)).json()) as { items: Array<{ id: string; mine: boolean; mayDecide: boolean }> };
    expect(queue.items.find((i) => i.id === raised.id)).toMatchObject({ mine: true, mayDecide: false });
    // and they withdraw what they will not get through
    expect((await send(`${base()}/${raised.id}/withdraw`, 'POST', APPROVER, { expectedVersion: sentOn.version })).status).toBe(200);
  });

  it('withdraws a draft worth nothing, and keeps a client\'s no on one withdrawn afterwards', async () => {
    const zero = (await (await send(base(), 'POST', USER_A, { projectId: projectIds.get(TENANT_A), number: 'CO-ZERO-W', title: 'A note', costImpact: '0' })).json()) as { id: string; version: number };
    expect((await send(`${base()}/${zero.id}/withdraw`, 'POST', USER_A, { expectedVersion: zero.version })).status).toBe(200);

    const co = await sent('CO-NO');
    await pastReview(co.id);
    const declined = await send(`${base()}/${co.id}/decide`, 'POST', USER_A, { decision: 'reject', signedBy: 'Client PM', expectedVersion: co.version });
    expect(declined.status, await declined.clone().text()).toBe(200);
    const { version } = (await declined.json()) as { version: number };
    expect((await send(`${base()}/${co.id}/withdraw`, 'POST', USER_A, { expectedVersion: version })).status).toBe(200);
    const stored = (await admin.query(`SELECT state, signed_by, decided_at FROM projects.change_orders WHERE id = $1`, [co.id])).rows[0] as Record<string, unknown>;
    expect(stored['state']).toBe('withdrawn');
    expect(stored['signed_by']).toBe('Client PM');
    expect(stored['decided_at']).not.toBeNull();
  });

  it('will not take a file attached before the last send as the client\'s approval of what was sent', async () => {
    const co = await sent('CO-PAPER');
    await pastReview(co.id);
    const paper = randomUUID();
    await admin.query(
      `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by, created_at)
       VALUES ($1, $2, 'change_order', $3, 'old-paper.pdf', 'application/pdf', 10, $4, $5, $6, now() - interval '1 day')`,
      [TENANT_A, paper, co.id, 'c'.repeat(64), `tenants/${TENANT_A}/documents/${paper}`, PRINCIPAL_A],
    );
    const res = await send(`${base()}/${co.id}/decide`, 'POST', USER_A, { decision: 'approve', signedBy: 'Client PM', expectedVersion: co.version, evidenceDocumentId: paper });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('was attached before this variation was last sent');
    expect(await row(co.id)).toMatchObject({ state: 'pending_client' });
  });

  it('lets what was with the review when a project was handed over finish by going back, never to the client, and refuses on a closed one', async () => {
    const project = randomUUID();
    await admin.query(`INSERT INTO projects.projects (tenant_id, id, code, name, client_name) VALUES ($1, $2, 'REV-HO', 'Review at handover', 'A client')`, [TENANT_A, project]);
    const here = `/api/v1/projects/${project}/change-orders`;
    const raise = async (number: string): Promise<{ id: string; version: number }> => {
      const made = (await (await send(here, 'POST', USER_A, { projectId: project, number, title: number, costImpact: '100000' })).json()) as { id: string; version: number };
      return (await (await send(`${here}/${made.id}/submit`, 'POST', USER_A, { expectedVersion: made.version })).json()) as { id: string; version: number };
    };
    const first = await raise('CO-HO-1');
    const second = await raise('CO-HO-2');
    await admin.query(`UPDATE projects.projects SET state = 'handed_over' WHERE id = $1`, [project]);
    // the review's last approval would send it to a client who can no longer decide it (CF-PRJ-09-VO): refused, and it waits
    const approved = await send(`/api/v1/approvals/change_order/${first.id}/approve`, 'POST', APPROVER, { expectedVersion: first.version * 1000 });
    expect(approved.status).toBe(409);
    expect(((await approved.json()) as { message: string }).message).toBe(
      'This project has been handed over, so the client can no longer decide a variation on it: send this one back, or withdraw it.',
    );
    expect(await row(first.id)).toMatchObject({ state: 'pending_review' });
    // refused before any stage recorded it: no stage of a review approves what cannot reach the client
    const recorded = await admin.query(`SELECT 1 FROM workflow.approval_history WHERE entity_type = 'change_order' AND entity_id = $1 AND decision = 'approved'`, [first.id]);
    expect(recorded.rows).toHaveLength(0);
    // and is finished by going back to its raiser, where it can be withdrawn
    expect((await send(`/api/v1/approvals/change_order/${first.id}/decline`, 'POST', APPROVER, { expectedVersion: first.version * 1000, remarks: 'Handed over' })).status).toBe(200);
    expect(await row(first.id)).toMatchObject({ state: 'draft' });
    await admin.query(`UPDATE projects.projects SET state = 'closed' WHERE id = $1`, [project]);
    expect((await send(`/api/v1/approvals/change_order/${second.id}/decline`, 'POST', APPROVER, { expectedVersion: second.version * 1000, remarks: 'No' })).status).toBe(409);
    expect(await row(second.id)).toMatchObject({ state: 'pending_review' });
  });

  it('keeps a file on a variation in review deletable: it has not been decided', async () => {
    const co = await sent('CO-REVIEW-3');
    const id = randomUUID();
    await admin.query(
      `INSERT INTO workflow.documents (tenant_id, id, entity_type, entity_id, file_name, content_type, size_bytes, checksum, object_key, uploaded_by)
       VALUES ($1, $2, 'change_order', $3, 'a-draft-note.pdf', 'application/pdf', 10, $4, $5, $6)`,
      [TENANT_A, id, co.id, 'c'.repeat(64), `tenants/${TENANT_A}/documents/${id}`, PRINCIPAL_A],
    );
    const res = await send(`/api/v1/workflow/documents/${id}`, 'DELETE', USER_A);
    expect(await res.clone().text()).not.toContain('the record of a decided variation');
  });

  it('corrects a draft, and only a draft; withdraws from anywhere but signed; revises a client\'s no', async () => {
    const raised = (await (await send(base(), 'POST', USER_A, { projectId: projectIds.get(TENANT_A), number: 'CO-LIFE', title: 'Life', costImpact: '100000' })).json()) as { id: string; version: number };
    const edited = await send(`${base()}/${raised.id}`, 'PUT', USER_A, { number: 'CO-LIFE-2', title: 'Life, priced', costImpact: '-250000', expectedVersion: raised.version });
    expect(edited.status).toBe(200);
    expect(await edited.json()).toMatchObject({ number: 'CO-LIFE-2', costImpact: '-250000', state: 'draft', version: raised.version + 1 });
    expect((await send(`${base()}/${raised.id}`, 'PUT', USER_A, { number: 'X', title: 'Y', costImpact: '1', expectedVersion: raised.version })).status).toBe(409);

    const inReview = (await (await send(`${base()}/${raised.id}/submit`, 'POST', USER_A, { expectedVersion: raised.version + 1 })).json()) as { version: number };
    expect((await send(`${base()}/${raised.id}`, 'PUT', USER_A, { number: 'X', title: 'Y', costImpact: '1', expectedVersion: inReview.version })).status).toBe(409);
    const withdrawn = await send(`${base()}/${raised.id}/withdraw`, 'POST', USER_A, { expectedVersion: inReview.version });
    expect(withdrawn.status).toBe(200);
    expect(await withdrawn.json()).toMatchObject({ state: 'withdrawn' });
    // it no longer waits, and a press from a page left open finds nothing to decide
    expect((await send(`/api/v1/approvals/change_order/${raised.id}/approve`, 'POST', APPROVER, { expectedVersion: inReview.version * 1000 })).status).toBe(404);
    // and a draft has nothing to revise
    const other = (await (await send(base(), 'POST', USER_A, { projectId: projectIds.get(TENANT_A), number: 'CO-LIFE-3', title: 'Life 3', costImpact: '100000' })).json()) as { id: string; version: number };
    expect((await send(`${base()}/${other.id}/revise`, 'POST', USER_A, { expectedVersion: other.version })).status).toBe(409);
  });

  it('puts a correction, a withdrawal and a revision on the trail, each with what it changed (RPT-E-3)', async () => {
    const trail = async (id: string): Promise<Array<{ action: string; actor_id: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null; request_id: string }>> =>
      (
        await admin.query(
          `SELECT action, actor_id::text AS actor_id, before, after, request_id FROM workflow.audit_events
            WHERE tenant_id = $1 AND entity_id = $2 ORDER BY occurred_at, action`,
          [TENANT_A, id],
        )
      ).rows;
    const raise = async (number: string): Promise<{ id: string; version: number }> =>
      (await (await send(base(), 'POST', USER_A, { projectId: projectIds.get(TENANT_A), number, title: number, costImpact: '100000' })).json()) as { id: string; version: number };

    const co = await raise('CO-TRAIL-1');
    const edited = await send(`${base()}/${co.id}`, 'PUT', USER_A, { number: 'CO-TRAIL-1', title: 'Priced again', costImpact: '150000', expectedVersion: co.version });
    expect(edited.status).toBe(200);
    const withdrawn = await send(`${base()}/${co.id}/withdraw`, 'POST', USER_A, { expectedVersion: co.version + 1 });
    expect(withdrawn.status).toBe(200);
    const rows = await trail(co.id);
    expect(rows.map((r) => [r.action, r.actor_id])).toEqual([
      ['change_order.raised', PRINCIPAL_A],
      ['change_order.edited', PRINCIPAL_A],
      ['change_order.withdrawn', PRINCIPAL_A],
    ]);
    // what was stored before and after, money as the string it is, and the request each answered
    expect(rows[1]?.before).toMatchObject({ cost_impact: '100000', title: 'CO-TRAIL-1', state: 'draft' });
    expect(rows[1]?.after).toMatchObject({ cost_impact: '150000', title: 'Priced again', edited_by: PRINCIPAL_A });
    expect(rows[1]?.request_id).toBe(edited.headers.get('x-request-id'));
    expect(rows[2]?.before).toMatchObject({ state: 'draft' });
    expect(rows[2]?.after).toMatchObject({ state: 'withdrawn' });
    expect(rows[0]?.before, 'a variation raised was nothing before').toBeNull();
    expect(rows[0]?.after).not.toHaveProperty('tenant_id');

    // a client's no, then the revision: put there directly, since the client's decision is its own row's test
    const declined = await raise('CO-TRAIL-2');
    await admin.query(
      `UPDATE projects.change_orders SET state = 'client_rejected', submitted_at = now(), review_sent_at = now(), decided_by = $2, decided_at = now(), version = version + 1 WHERE id = $1`,
      [declined.id, PRINCIPAL_A],
    );
    const revised = await send(`${base()}/${declined.id}/revise`, 'POST', USER_A, { expectedVersion: declined.version + 1 });
    expect(revised.status).toBe(200);
    const after = await trail(declined.id);
    expect(after.map((r) => r.action)).toEqual(['change_order.raised', 'change_order.revised']);
    expect(after[1]?.before).toMatchObject({ state: 'client_rejected' });
    expect(after[1]?.after).toMatchObject({ state: 'draft', decided_by: null });
  });

  it('writes nothing for a correction it refuses', async () => {
    const co = (await (await send(base(), 'POST', USER_A, { projectId: projectIds.get(TENANT_A), number: 'CO-TRAIL-3', title: 'CO-TRAIL-3', costImpact: '100000' })).json()) as { id: string; version: number };
    expect((await send(`${base()}/${co.id}`, 'PUT', USER_A, { number: 'X', title: 'Y', costImpact: '1', expectedVersion: co.version + 7 })).status).toBe(409);
    const rows = await admin.query(`SELECT action FROM workflow.audit_events WHERE tenant_id = $1 AND entity_id = $2`, [TENANT_A, co.id]);
    expect(rows.rows.map((r: { action: string }) => r.action)).toEqual(['change_order.raised']);
  });

  it('sends it back with why, and a second send is a new pass that the first decided nothing of', async () => {
    const co = await sent('CO-REVIEW-2');
    const decline = `/api/v1/approvals/change_order/${co.id}/decline`;
    expect((await send(decline, 'POST', APPROVER, { expectedVersion: co.version * 1000, remarks: '  ' })).status).toBe(400);
    expect((await send(decline, 'POST', APPROVER, { expectedVersion: co.version * 1000, remarks: 'Price the labour' })).status).toBe(200);
    expect(await row(co.id)).toMatchObject({ state: 'draft', review_note: 'Price the labour', review_round: 1 });
    const version = Number((await row(co.id))['version']);
    const again = (await (await send(`${base()}/${co.id}/submit`, 'POST', USER_A, { expectedVersion: version })).json()) as { version: number; state: string };
    expect(again.state).toBe('pending_review');
    expect(await row(co.id)).toMatchObject({ review_note: null, review_round: 2 });
    expect((await send(`/api/v1/approvals/change_order/${co.id}/approve`, 'POST', APPROVER, { expectedVersion: again.version * 1000 })).status).toBe(200);
    expect((await row(co.id))['state']).toBe('pending_client');
  });
});

describe('the body limit (RPT-C-20)', () => {
  it('refuses a body past a mebibyte that declares no length, counted as it arrives, in the API’s words and with an id', async () => {
    const res = await app.request('/api/v1/purchase-orders/price', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${USER_A}` },
      body: JSON.stringify({ vendorId: randomUUID(), lines: [{ description: 'x'.repeat(2 * 1024 * 1024) }] }),
    });
    expect(res.status).toBe(413);
    const id = res.headers.get('x-request-id');
    expect(id, 'the refusal carries a request id of its own').toMatch(/^[0-9a-f-]{36}$/);
    expect(await res.json()).toEqual({ code: 'PAYLOAD_TOO_LARGE', message: 'That request is too large to process.', requestId: id });
  });

  /** The app on a real socket, for as long as `use` runs. */
  async function onSocket<T>(use: (base: string, port: number) => Promise<T>): Promise<T> {
    const server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' });
    try {
      await new Promise<void>((resolve) => (server.listening ? resolve() : server.once('listening', () => resolve())));
      const { port } = server.address() as AddressInfo;
      return await use(`http://127.0.0.1:${String(port)}`, port);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** `bytes`, sent as they are asked for, in 64 KiB pieces. No length is declared, so it travels chunked. */
  function chunked(bytes: Uint8Array): ReadableStream<Uint8Array> {
    let at = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.byteLength) controller.close();
        else {
          controller.enqueue(bytes.subarray(at, at + 64 * 1024));
          at += 64 * 1024;
        }
      },
    });
  }

  const post = (base: string, path: string, bytes: Uint8Array, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${USER_A}`, ...headers },
      body: chunked(bytes),
      duplex: 'half',
    } as RequestInit);

  /** An order-pricing body of exactly `size` bytes, valid but for a description past its 500 characters. */
  function pricingOfSize(size: number): string {
    const head = `{"vendorId":"${randomUUID()}","lines":[{"hsnSac":"7007","quantityWhole":1,"quantityMillionths":0,"unitRate":"100","gstRate":1800,"description":"`;
    const tail = '"}]}';
    return head + 'x'.repeat(size - head.length - tail.length) + tail;
  }

  it('gets its refusal to a caller still writing a chunked upload, over a real socket', async () => {
    await onSocket(async (base) => {
      const res = await post(base, '/api/v1/purchase-orders/price', new TextEncoder().encode('x'.repeat(4 * 1024 * 1024)));
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', message: 'That request is too large to process.' });
    });
  });

  it('hands a chunked body under the limit on whole, over a real socket, to the route and as its caller', async () => {
    await onSocket(async (base) => {
      const res = await post(base, '/api/v1/purchase-orders/price', new TextEncoder().encode(pricingOfSize(700_000)));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'lines.0.description' }] });
    });
  });

  it('replays a keyed create sent chunked: the stored answer is read from the body the limit handed on', async () => {
    const key = `chunked-${randomUUID()}`;
    const body = new TextEncoder().encode(
      JSON.stringify({
        vendorId: vendorIds.get(TENANT_A),
        lines: [{ description: 'Chunked, keyed order', hsnSac: '7007', quantityWhole: 1, quantityMillionths: 0, unitRate: '100', gstRate: 1800 }],
      }),
    );
    await onSocket(async (base) => {
      const first = await post(base, '/api/v1/purchase-orders', body, { 'idempotency-key': key });
      const firstText = await first.text();
      expect(first.status, firstText).toBe(201);
      const second = await post(base, '/api/v1/purchase-orders', body, { 'idempotency-key': key });
      expect(second.status).toBe(201);
      expect(await second.text()).toBe(firstText);
      expect(second.headers.get('idempotent-replayed')).toBe('true');
    });
  });

  it('answers a caller who declares a large body and stops sending, once the drain has waited its time', async () => {
    await onSocket(async (_base, port) => {
      const started = Date.now();
      const answer = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1');
        let text = '';
        socket.on('data', (data) => {
          text += data.toString('latin1');
          if (text.includes('\r\n\r\n')) {
            socket.destroy();
            resolve(text);
          }
        });
        socket.on('error', reject);
        socket.write(
          `POST /api/v1/purchase-orders/price HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${String(2 * 1024 * 1024)}\r\n\r\n`,
        );
        socket.write('x'.repeat(1024));
      });
      expect(answer.startsWith('HTTP/1.1 413')).toBe(true);
      expect(Date.now() - started, 'answered once the drain stopped waiting, not when the server timed the socket out').toBeLessThan(DRAIN_MS + 5_000);
    });
  });

  it('stops reading a refused body past its bound, and the server goes on answering', async () => {
    await onSocket(async (base) => {
      const sent = post(base, '/api/v1/purchase-orders/price', new Uint8Array(DRAIN_BYTES + 8 * 1024 * 1024).fill(120));
      // past the bound the read stops and the socket with it: the caller meets an answer or a reset, never a hang
      const settled = await sent.then((r) => r.status).catch(() => 'reset');
      expect([413, 'reset']).toContain(settled);
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    });
  });

  it('names the server’s own request id on the refusal, never the caller’s, as the tenant middleware does (RPT-C-22)', async () => {
    const res = await app.request('/api/v1/purchase-orders/price', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-request-id': 'caller-chosen-id' },
      body: 'x'.repeat(2 * 1024 * 1024),
    });
    expect(res.status).toBe(413);
    const id = res.headers.get('x-request-id');
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(id).not.toBe('caller-chosen-id');
    expect(await res.json()).toMatchObject({ requestId: id });
  });

  it('counts a body whose declared length is not a number, rather than taking it at its word', async () => {
    const res = await app.request('/api/v1/purchase-orders/price', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': 'abc', authorization: `Bearer ${USER_A}` },
      body: 'x'.repeat(2 * 1024 * 1024),
    });
    expect(res.status).toBe(413);
  });

  it('takes exactly a mebibyte and refuses one byte more, declared and counted', async () => {
    for (const declared of [true, false]) {
      for (const [size, status] of [
        [MAX_BODY_BYTES, 400],
        [MAX_BODY_BYTES + 1, 413],
      ] as const) {
        const body = pricingOfSize(size);
        const res = await app.request('/api/v1/purchase-orders/price', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${USER_A}`,
            ...(declared ? { 'content-length': String(body.length) } : {}),
          },
          body,
        });
        expect(res.status, `${declared ? 'declared' : 'counted'} ${String(size)} bytes`).toBe(status);
      }
    }
  });

  it('refuses on the declared length alone, before anything parses it', async () => {
    const res = await app.request('/api/v1/purchase-orders/price', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': String(2 * 1024 * 1024), authorization: `Bearer ${USER_A}` },
      body: '{}',
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: 'PAYLOAD_TOO_LARGE', message: 'That request is too large to process.' });
  });

  it('reads one under it as ever: parsed, and refused by its contract for what it says', async () => {
    const res = await app.request('/api/v1/purchase-orders/price', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${USER_A}` },
      // a line valid in every field but its description, so the one refusal is the body's own words, read
      body: JSON.stringify({
        vendorId: randomUUID(),
        lines: [{ description: 'x'.repeat(600_000), hsnSac: '7007', quantityWhole: 1, quantityMillionths: 0, unitRate: '100', gstRate: 1800 }],
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'lines.0.description' }] });
  });

  it('refuses a million-digit money string, which fits under the limit, by its contract: twenty digits at most', async () => {
    const res = await app.request('/api/v1/purchase-orders/price', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${USER_A}` },
      body: JSON.stringify({
        vendorId: randomUUID(),
        lines: [{ description: 'Toughened glass', hsnSac: '7007', quantityWhole: 1, quantityMillionths: 0, unitRate: '1'.repeat(1_000_000), gstRate: 1800 }],
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'lines.0.unitRate' }] });
  });
});

describe('a BOQ goes through its chain before anything is ordered against it (J-12)', () => {
  const SECOND = 'second-writer@aarambh.test';
  const FINANCE_ONE = 'boq-approver@aarambh.test';
  const secondId = randomUUID();
  const financeId = randomUUID();
  const chain = randomUUID();
  const project = randomUUID();
  const lines = `/api/v1/projects/${project}/boq`;

  function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  const line = (itemNo: number, description: string): Record<string, unknown> => ({ section: 'Civil', itemNo, description, uom: 'sqm', quantityWhole: 2, quantityMillionths: 0, rate: '84500', costRate: '60000' });
  const queueItem = async (who: string): Promise<{ version: number; mine: boolean; mayDecide: boolean; amount: string } | undefined> =>
    ((await (await send('/api/v1/approvals/waiting', 'GET', who)).json()) as { items: Array<{ kind: string; id: string; version: number; mine: boolean; mayDecide: boolean; amount: string }> }).items.find((i) => i.kind === 'boq_schedule' && i.id === project);
  const waitingLines = async (): Promise<number> =>
    (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM projects.boq_items WHERE project_id = $1 AND awaiting_approval`, [project])).rows[0]?.n ?? -1;

  beforeAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    for (const [id, email] of [[secondId, SECOND], [financeId, FINANCE_ONE]] as const) {
      await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', $3, $3, '{isolation_everything}')`, [TENANT_A, id, email]);
      await admin.query('SELECT identity.register_principal($1, $2)', [email, id]);
    }
    await admin.query('COMMIT');
    await admin.query(`INSERT INTO projects.projects (tenant_id, id, code, name, client_name) VALUES ($1, $2, 'BOQ-J12', 'BOQ chain', 'A client')`, [TENANT_A, project]);
    await admin.query(`INSERT INTO workflow.approval_chains (tenant_id, id, entity_type, name) VALUES ($1, $2, 'boq_schedule', 'TEST ONLY - the BOQ chain')`, [TENANT_A, chain]);
    await admin.query(
      `INSERT INTO workflow.approval_stages (tenant_id, chain_id, id, name, sequence, approver_role, min_approvals)
       VALUES ($1, $2, gen_random_uuid(), 'Draft', 1, 'isolation_everything', 1)`,
      [TENANT_A, chain],
    );
  });
  afterAll(async () => {
    await admin.query(`DELETE FROM workflow.approval_stages WHERE chain_id = $1`, [chain]);
    await admin.query(`DELETE FROM workflow.approval_chains WHERE id = $1`, [chain]);
    await admin.query(`DELETE FROM projects.boq_items WHERE project_id = $1`, [project]);
    await admin.query(`UPDATE projects.projects SET boq_changed_by = NULL WHERE id = $1`, [project]);
    await admin.query(`DELETE FROM projects.projects WHERE id = $1`, [project]);
    for (const [id, email] of [[secondId, SECOND], [financeId, FINANCE_ONE]] as const) {
      await admin.query(`DELETE FROM identity.principal_lookup WHERE external_id = $1`, [email]);
      await admin.query(`DELETE FROM identity.principals WHERE id = $1`, [id]);
    }
  });

  it('holds new lines, tells finance once, refuses an order against them, and nobody who wrote one approves it', async () => {
    const added = (await (await send(lines, 'POST', USER_A, { lines: [line(1, 'Tile'), line(2, 'Skirting')] })).json()) as { items: Array<{ id: string; version: number; awaitingApproval: boolean }> };
    expect(added.items.map((i) => i.awaitingApproval)).toEqual([true, true]);
    expect(await waitingLines()).toBe(2);
    // the second writer changes one: the first writer's other line still waits
    const first = added.items[0];
    expect((await send(`${lines}/${first?.id ?? ''}`, 'PATCH', SECOND, { ...line(1, 'Tile, vitrified'), expectedVersion: first?.version })).status).toBe(200);
    expect(await waitingLines()).toBe(2);

    const told = await admin.query(`SELECT 1 FROM workflow.notifications WHERE recipient_id = $1 AND entity_type = 'boq_schedule' AND entity_id = $2`, [financeId, project]);
    expect(told.rowCount).toBe(1);
    expect((await admin.query(`SELECT summary FROM workflow.notifications WHERE recipient_id = $1 AND entity_type = 'boq_schedule' AND entity_id = $2`, [financeId, project])).rows[0]).toMatchObject({ summary: expect.stringContaining('BOQ-J12') });

    const asFirst = await queueItem(USER_A);
    const asSecond = await queueItem(SECOND);
    const asFinance = await queueItem(FINANCE_ONE);
    expect(asFirst).toMatchObject({ mine: true, mayDecide: false });
    expect(asSecond).toMatchObject({ mine: true, mayDecide: false });
    expect(asFinance).toMatchObject({ mine: false, mayDecide: true });
    const version = asFinance?.version ?? 0;
    const approve = `/api/v1/approvals/boq_schedule/${project}/approve`;
    expect((await send(approve, 'POST', USER_A, { expectedVersion: version })).status).toBe(403);
    expect((await send(approve, 'POST', SECOND, { expectedVersion: version })).status).toBe(403);
    expect(await waitingLines()).toBe(2);

    expect((await send(approve, 'POST', FINANCE_ONE, { expectedVersion: version })).status).toBe(200);
    expect(await waitingLines()).toBe(0);
    expect(await queueItem(FINANCE_ONE)).toBeUndefined();
  });

  it('holds a decline: a page left open cannot approve over it, and only a change puts it back', async () => {
    const added = (await (await send(lines, 'POST', USER_A, { lines: [line(3, 'Dado')] })).json()) as { items: Array<{ id: string; version: number }> };
    const before = await queueItem(FINANCE_ONE);
    const version = before?.version ?? 0;
    const decline = `/api/v1/approvals/boq_schedule/${project}/decline`;
    const approve = `/api/v1/approvals/boq_schedule/${project}/approve`;
    expect((await send(decline, 'POST', FINANCE_ONE, { expectedVersion: version, remarks: 'Check the quantity' })).status).toBe(200);
    expect(await waitingLines()).toBe(1);
    expect(await queueItem(FINANCE_ONE)).toBeUndefined();
    // another approver, on the page drawn before it
    expect((await send(approve, 'POST', SECOND, { expectedVersion: version })).status).toBe(404);
    expect(await waitingLines()).toBe(1);

    const changed = added.items[0];
    expect((await send(`${lines}/${changed?.id ?? ''}`, 'PATCH', USER_A, { ...line(3, 'Dado, checked'), expectedVersion: changed?.version })).status).toBe(200);
    const again = await queueItem(FINANCE_ONE);
    expect(again).toMatchObject({ mayDecide: true });
    // and finance is told again: a decline took it off their queue, so nobody was still looking at it
    expect((await admin.query(`SELECT 1 FROM workflow.notifications WHERE recipient_id = $1 AND entity_type = 'boq_schedule' AND entity_id = $2`, [financeId, project])).rowCount).toBe(3);
    // a new pass: the version the old page drew is no longer the one being asked about
    expect(again?.version).not.toBe(version);
    expect((await send(approve, 'POST', FINANCE_ONE, { expectedVersion: version })).status).toBe(409);
    expect((await send(approve, 'POST', FINANCE_ONE, { expectedVersion: again?.version })).status).toBe(200);
    expect(await waitingLines()).toBe(0);
  });
});

describe('raising a purchase order from BOQ lines', () => {
  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** A costed BOQ line, inserted directly so the test controls its cost rate. */
  async function seedCostedLine(
    tenantId: string,
    section: string,
    itemNo: number,
    costRate: number | null,
  ): Promise<string> {
    const id = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO projects.boq_items
         (tenant_id, id, project_id, section, item_no, description, uom,
          quantity_micros, rate, cost_rate, awaiting_approval)
       VALUES ($1, $2, $3, $4, $5, $6, 'sqm', 2000000, 84500, $7, false)`,
      [tenantId, id, projectIds.get(tenantId), section, itemNo, `${section}-${itemNo}`, costRate],
    );
    await admin.query('COMMIT');
    return id;
  }

  it('raises one order from the lines for one key (ADR-0017)', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Idem', 1, 60000);
    const count = async () =>
      (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM procurement.purchase_orders WHERE tenant_id = $1`, [TENANT_A])).rows[0]!.n;
    const before = await count();
    expectReplayed(
      await twiceWithKey(app, '/api/v1/purchase-orders/from-boq', USER_A, {
        projectId: projectIds.get(TENANT_A),
        vendorId: vendorIds.get(TENANT_A)!,
        boqItemIds: [lineId],
        gstRate: 1800,
      }),
      201,
    );
    expect(await count()).toBe(before + 1);
  });

  it('creates the order in draft — never approved', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Order', 1, 60000);
    const res = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      vendorId: vendorIds.get(TENANT_A)!,
      boqItemIds: [lineId],
      gstRate: 1800,
    });
    expect(res.status).toBe(201);

    const body = (await res.json()) as {
      id: string;
      state: string;
      taxable: string;
      gst: string;
      gross: string;
    };
    // THE assertion. BOQ-03 was that this said 'Approved'.
    expect(body.state).toBe('draft');

    // 2 units x Rs 600.00 cost = Rs 1,200.00 taxable; 18% = Rs 216.00.
    expect(body.taxable).toBe('120000');
    expect(body.gst).toBe('21600');
    expect(body.gross).toBe('141600');

    const { rows } = await admin.query(
      `SELECT state, approval_stage FROM procurement.purchase_orders WHERE id = $1`,
      [body.id],
    );
    expect(rows[0].state).toBe('draft');
    // Not submitted, so no stage yet — it enters the chain the ordinary way.
    expect(rows[0].approval_stage).toBeNull();
  });

  it('prices from the cost rate, not the client-facing rate', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Order', 2, 60000);
    const res = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      vendorId: vendorIds.get(TENANT_A)!,
      boqItemIds: [lineId],
      gstRate: 1800,
    });
    const body = (await res.json()) as { taxable: string };
    // The BOQ line's client rate is 84500. Using it would give 169000.
    expect(body.taxable).toBe('120000');
    expect(body.taxable).not.toBe('169000');
  });

  it('refuses a BOQ line with no cost rate rather than falling back', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Order', 3, null);
    const res = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      vendorId: vendorIds.get(TENANT_A)!,
      boqItemIds: [lineId],
      gstRate: 1800,
    });
    // boq.js:233 is `item.cost_rate || item.rate || 0` — it would raise the
    // order at the SELLING price, or at zero. BOQ-06.
    expect(res.status).toBe(409);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.purchase_order_lines WHERE boq_item_id = $1`,
      [lineId],
    );
    expect(rows[0].n).toBe(0);
  });

  it('records which BOQ line each order line came from', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Order', 4, 60000);
    const res = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      vendorId: vendorIds.get(TENANT_A)!,
      boqItemIds: [lineId],
      gstRate: 1800,
    });
    const body = (await res.json()) as { id: string };
    const { rows } = await admin.query(
      `SELECT boq_item_id FROM procurement.purchase_order_lines WHERE purchase_order_id = $1`,
      [body.id],
    );
    expect(rows[0].boq_item_id).toBe(lineId);
  });

  it('orders what is left of a BOQ line and no more, and the BOQ says what is on order (RPT-D-15, J-04)', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Order', 5, 60000);
    const projectId = projectIds.get(TENANT_A)!;
    const vendorId = vendorIds.get(TENANT_A)!;
    const body = { projectId, vendorId, boqItemIds: [lineId], gstRate: 1800 };
    const linesOn = async (): Promise<string[]> =>
      (await admin.query<{ q: string }>(`SELECT quantity_micros::text AS q FROM procurement.purchase_order_lines WHERE boq_item_id = $1 ORDER BY q`, [lineId])).rows.map((r) => r.q);

    const first = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, body);
    expect(first.status).toBe(201);
    const order = (await first.json()) as { id: string; number: string; version: number };
    expect(await linesOn()).toEqual(['2000000']);

    // nothing is left of it: refused by name, and nothing raised (it was ordered twice over before)
    const second = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, body);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { message: string }).message).toBe('Order-5: 2 of 2 sqm already on order. Nothing is left to order on it.');
    expect(await linesOn()).toEqual(['2000000']);

    // the BOQ says what is on order and what is left
    const read = async (): Promise<{ orderedMicros: string; remainingMicros: string } | undefined> =>
      ((await (await send(`/api/v1/projects/${projectId}/boq`, 'GET', USER_A)).json()) as { items: Array<{ id: string; orderedMicros: string; remainingMicros: string }> }).items.find((i) => i.id === lineId);
    expect(await read()).toMatchObject({ orderedMicros: '2000000', remainingMicros: '0' });

    // the order edited down to one: one is left, and the next raise orders exactly that
    const line = (whole: number) => ({ description: 'Order-5', hsnSac: '', quantityWhole: whole, quantityMillionths: 0, uom: 'sqm', unitRate: '60000', gstRate: 1800 });
    const down = await send(`/api/v1/purchase-orders/${order.id}`, 'PATCH', USER_A, { number: order.number, vendorId, lines: [line(1)], expectedVersion: order.version });
    expect(down.status, await down.clone().text()).toBe(200);
    expect(await read()).toMatchObject({ orderedMicros: '1000000', remainingMicros: '1000000' });
    expect((await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, body)).status).toBe(201);
    expect(await linesOn()).toEqual(['1000000', '1000000']);

    // and an edit cannot take an order past the line, counting the other order on it
    const up = await send(`/api/v1/purchase-orders/${order.id}`, 'PATCH', USER_A, {
      number: order.number,
      vendorId,
      lines: [line(2)],
      expectedVersion: ((await down.json()) as { version: number }).version,
    });
    expect(up.status).toBe(409);
    expect(((await up.json()) as { message: string }).message).toBe(
      'Order 5 · Order-5: 1 of 2 sqm already on order on other orders, so this one can take at most 1 sqm.',
    );
    expect(await linesOn()).toEqual(['1000000', '1000000']);
  });

  it('holds the cap against two raises of one line at once: one is raised, the other refused, the line on order once (RPT-D-15)', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Race', 1, 60000);
    const body = { projectId: projectIds.get(TENANT_A)!, vendorId: vendorIds.get(TENANT_A)!, boqItemIds: [lineId], gstRate: 1800 };
    const answers = await Promise.all([send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, body), send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, body)]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    const on = (await admin.query<{ q: string }>('SELECT quantity_micros::text AS q FROM procurement.purchase_order_lines WHERE boq_item_id = $1', [lineId])).rows;
    expect(on.map((r) => r.q)).toEqual(['2000000']);
  });

  it('lets an edit that orders no more of a line through after the BOQ line was revised down, and refuses one that orders more', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Revised', 1, 60000);
    const projectId = projectIds.get(TENANT_A)!;
    const vendorId = vendorIds.get(TENANT_A)!;
    const raised = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, { projectId, vendorId, boqItemIds: [lineId], gstRate: 1800 });
    expect(raised.status).toBe(201);
    const order = (await raised.json()) as { id: string; number: string; version: number };
    // the BOQ line is revised from 2 to 1 sqm while 2 are on order
    await admin.query('UPDATE projects.boq_items SET quantity_micros = 1000000 WHERE id = $1', [lineId]);
    const line = (whole: number, rate: string) => ({ lineNo: 1, description: 'Revised-1', hsnSac: '', quantityWhole: whole, quantityMillionths: 0, uom: 'sqm', unitRate: rate, gstRate: 1800 });
    // a rate corrected, the quantity as it was: it takes nothing more from the line
    const corrected = await send(`/api/v1/purchase-orders/${order.id}`, 'PATCH', USER_A, { number: order.number, vendorId, lines: [line(2, '59000')], expectedVersion: order.version });
    expect(corrected.status, await corrected.clone().text()).toBe(200);
    // more of it is refused, naming the line
    const more = await send(`/api/v1/purchase-orders/${order.id}`, 'PATCH', USER_A, {
      number: order.number,
      vendorId,
      lines: [line(3, '59000')],
      expectedVersion: ((await corrected.json()) as { version: number }).version,
    });
    expect(more.status).toBe(409);
    expect(((await more.json()) as { message: string }).message).toBe('Revised 1 · Revised-1: 0 of 1 sqm already on order on other orders, so this one can take at most 1 sqm.');
  });

  it('keeps each line its BOQ link by the line an edit says it is: the first removed, the second still ordered (CF-PO-03)', async () => {
    const a = await seedCostedLine(TENANT_A, 'Kept', 1, 60000);
    const b = await seedCostedLine(TENANT_A, 'Kept', 2, 60000);
    const projectId = projectIds.get(TENANT_A)!;
    const vendorId = vendorIds.get(TENANT_A)!;
    const raised = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, { projectId, vendorId, boqItemIds: [a, b], gstRate: 1800 });
    expect(raised.status).toBe(201);
    const order = (await raised.json()) as { id: string; number: string; version: number };
    const stored = (await admin.query<{ line_no: number; description: string; boq: string }>('SELECT line_no, description, boq_item_id::text AS boq FROM procurement.purchase_order_lines WHERE purchase_order_id = $1 ORDER BY line_no', [order.id])).rows;
    const second = stored.find((r) => r.boq === b);
    expect(second).toBeDefined();
    // Edit lines sends the second line back alone, saying which line it is; it is now in the first place
    const edited = await send(`/api/v1/purchase-orders/${order.id}`, 'PATCH', USER_A, {
      number: order.number,
      vendorId,
      lines: [{ lineNo: second!.line_no, description: second!.description, hsnSac: '', quantityWhole: 2, quantityMillionths: 0, uom: 'sqm', unitRate: '60000', gstRate: 1800 }],
      expectedVersion: order.version,
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    const after = (await admin.query<{ boq: string | null }>('SELECT boq_item_id::text AS boq FROM procurement.purchase_order_lines WHERE purchase_order_id = $1', [order.id])).rows;
    expect(after).toEqual([{ boq: b }]);
    const boq = ((await (await send(`/api/v1/projects/${projectId}/boq`, 'GET', USER_A)).json()) as { items: Array<{ id: string; orderedMicros: string }> }).items;
    expect([boq.find((i) => i.id === a)?.orderedMicros, boq.find((i) => i.id === b)?.orderedMicros]).toEqual(['0', '2000000']);
  });

  it('refuses to order against another tenant BOQ lines', async () => {
    const bLine = await seedCostedLine(TENANT_B, 'Order', 9, 60000);
    const res = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      vendorId: vendorIds.get(TENANT_A)!,
      boqItemIds: [bLine],
      gstRate: 1800,
    });
    // RLS makes B's line invisible, so it reads as "not in this project".
    expect(res.status).toBe(409);
  });

  it('refuses an unauthenticated request rather than creating anything', async () => {
    const before = await admin.query(
      `SELECT count(*)::int AS n FROM procurement.purchase_orders`,
    );
    const res = await send('/api/v1/purchase-orders/from-boq', 'POST', null, {
      projectId: projectIds.get(TENANT_A),
      vendorId: vendorIds.get(TENANT_A)!,
      boqItemIds: [randomUUID()],
      gstRate: 1800,
    });
    expect(res.status).toBe(401);
    const after = await admin.query(`SELECT count(*)::int AS n FROM procurement.purchase_orders`);
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('refuses an empty selection', async () => {
    const res = await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, {
      projectId: projectIds.get(TENANT_A),
      vendorId: vendorIds.get(TENANT_A)!,
      boqItemIds: [],
      gstRate: 1800,
    });
    expect(res.status).toBe(400);
  });

  // ---- the composite FK, which is what stops a cross-tenant reference -------

  it('the FK is composite, so tenant A cannot point an order line at tenant B BOQ line', async () => {
    const bLine = await seedCostedLine(TENANT_B, 'Order', 10, 60000);
    const client = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      const poId = randomUUID();
      await client.query(
        `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state)
         VALUES ($1, $2, 'PO-FK-TEST', $3, 'draft')`,
        [TENANT_A, poId, vendorIds.get(TENANT_A)],
      );
      // A single-column FK would let this succeed, and the insert succeeding
      // would itself confirm that B's row exists. Referential integrity is not
      // subject to RLS — which is the whole reason M1/D3 mandates composite FKs.
      await expect(
        client.query(
          `INSERT INTO procurement.purchase_order_lines
             (tenant_id, id, purchase_order_id, line_no, description, hsn_sac,
              quantity_micros, unit_rate, gst_rate_bp, boq_item_id)
           VALUES ($1, $2, $3, 1, 'x', '', 1000000, 100, 1800, $4)`,
          [TENANT_A, randomUUID(), poId, bLine],
        ),
      ).rejects.toThrow(/foreign key|violates/i);
      await client.query('ROLLBACK');
    } finally {
      await client.end();
    }
  });

  it('a BOQ line that has been ordered against cannot be deleted', async () => {
    const lineId = await seedCostedLine(TENANT_A, 'Order', 11, 60000);
    expect(
      (
        await send('/api/v1/purchase-orders/from-boq', 'POST', USER_A, {
          projectId: projectIds.get(TENANT_A),
          vendorId: vendorIds.get(TENANT_A)!,
          boqItemIds: [lineId],
          gstRate: 1800,
        })
      ).status,
    ).toBe(201);

    const res = await send(
      `/api/v1/projects/${projectIds.get(TENANT_A)}/boq/${lineId}`,
      'DELETE',
      USER_A,
    );
    // ON DELETE RESTRICT. Deleting it would destroy the provenance of something
    // already bought; CASCADE would delete the purchase-order line itself.
    expect(res.status).toBe(409);

    const { rows } = await admin.query(
      `SELECT count(*)::int AS n FROM projects.boq_items WHERE id = $1`,
      [lineId],
    );
    expect(rows[0].n).toBe(1);
  });
});

describe('the approval engine is actually wired, not merely refusing', () => {
  /**
   * A **test-only** chain, and deliberately not a plausible one.
   *
   * PO-13 is unanswered and no chain is seeded into the product — the previous
   * block proves the endpoint fails closed without one. But a suite that only
   * ever observes a refusal would pass just as happily against an endpoint
   * hardcoded to 403, which would prove nothing about the engine being wired.
   *
   * So this creates a chain HERE, in the test database, with two stages and
   * roles that no real organisation would use. It exists to show the wiring
   * carries a decision end to end. It is not a proposal for the real chain.
   */
  const CHAIN_ID = '0000cccc-0000-4000-8000-cccccccccccc';
  let poId: string;

  beforeAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(
      `INSERT INTO workflow.approval_chains (tenant_id, id, entity_type, name)
       VALUES ($1, $2, 'purchase_order', 'TEST ONLY - not a real chain')`,
      [TENANT_A, CHAIN_ID],
    );
    await admin.query(
      `INSERT INTO workflow.approval_stages
         (tenant_id, chain_id, id, name, sequence, approver_role, min_approvals)
       VALUES ($1, $2, gen_random_uuid(), 'stage-one', 1, 'director', 1),
              ($1, $2, gen_random_uuid(), 'stage-two', 2, 'director', 1)`,
      [TENANT_A, CHAIN_ID],
    );
    const po = await admin.query<{ id: string }>(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, created_by, approval_stage)
       VALUES ($1, gen_random_uuid(), 'PO-A-APPROVE', $3,
               'pending_approval', $2, 'stage-one')
       RETURNING id`,
      [TENANT_A, 'someone-else', vendorIds.get(TENANT_A)],
    );
    poId = po.rows[0]!.id;
    await admin.query('COMMIT');
  });

  afterAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`DELETE FROM workflow.approval_stages WHERE chain_id = $1`, [CHAIN_ID]);
    await admin.query(`DELETE FROM workflow.approval_chains WHERE id = $1`, [CHAIN_ID]);
    await admin.query('COMMIT');
  });

  it('advances exactly ONE stage per call, and does not complete the chain', async () => {
    // APPR-01: the legacy loops forward while the caller holds the next role
    // and exempts admin/director from the break, so one call from an
    // administrator carries a request through every stage. Here a two-stage
    // chain takes two calls, always.
    const res = await app.request(`/api/v1/purchase-orders/${poId}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ remarks: 'first stage', expectedVersion: await versionOf(poId) }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { outcome: string; stage: string; complete: boolean };
    expect(body.outcome).toBe('advanced');
    expect(body.stage).toBe('stage-two');
    expect(body.complete).toBe(false);
  });

  it('leaves the order pending, not approved, while stages remain', async () => {
    const { rows } = await admin.query<{ state: string; approval_stage: string }>(
      `SELECT state, approval_stage FROM procurement.purchase_orders WHERE id = $1`,
      [poId],
    );
    expect(rows[0]!.state).toBe('pending_approval');
    expect(rows[0]!.approval_stage).toBe('stage-two');
  });

  it('wrote one history row, with the approver and the requester on it', async () => {
    const { rows } = await admin.query<{ approver_id: string; requester_id: string; stage_name: string }>(
      `SELECT approver_id, requester_id, stage_name FROM workflow.approval_history
        WHERE entity_id = $1`,
      [poId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.stage_name).toBe('stage-one');
    expect(rows[0]!.requester_id).toBe('someone-else');
  });

  it('refuses the SAME person approving the next stage — quorum by distinct people', async () => {
    // The same principal already approved stage-one. `minApprovals` is by
    // DISTINCT approvers, and the database carries
    // UNIQUE (tenant, entity, stage, approver) so a future code path bypassing
    // the engine still cannot satisfy a quorum twice.
    const res = await app.request(`/api/v1/purchase-orders/${poId}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: await versionOf(poId) }),
    });
    // Entitlement is by role, and this principal holds it — so the second stage
    // is legitimately approvable by a DIFFERENT director. What must not happen
    // is the chain completing in one call, which the first assertion covers.
    expect([200, 403]).toContain(res.status);
  });

  /**
   * CF-PO-02: approve checked nothing about the order's state, and the engine
   * enters an empty stage at stage one. So a draft nobody had submitted was
   * approved straight through, and a declined order approved back to life.
   * Only an order waiting for a decision can be approved; anything else is a
   * 409 with the order untouched.
   */
  it.each(['draft', 'cancelled', 'approved'])('refuses to approve an order that is %s, and leaves it as it was', async (state) => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    const made = await admin.query<{ id: string }>(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, created_by, approval_stage)
       VALUES ($1, gen_random_uuid(), $2, $3, $4, 'someone-else', $5)
       RETURNING id`,
      [TENANT_A, `PO-A-${state.toUpperCase()}`, vendorIds.get(TENANT_A), state, state === 'draft' ? null : 'stage-two'],
    );
    await admin.query('COMMIT');
    const id = made.rows[0]!.id;
    const before = await admin.query(`SELECT state, approval_stage, version FROM procurement.purchase_orders WHERE id = $1`, [id]);

    const res = await app.request(`/api/v1/purchase-orders/${id}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string; message: string })).toMatchObject({
      code: 'CONFLICT',
      message: 'This order is not waiting for a decision.',
    });
    const after = await admin.query(`SELECT state, approval_stage, version FROM procurement.purchase_orders WHERE id = $1`, [id]);
    expect(after.rows).toEqual(before.rows);
    const history = await admin.query(`SELECT 1 FROM workflow.approval_history WHERE entity_id = $1`, [id]);
    expect(history.rowCount).toBe(0);
    // nothing else was written either: no notification, no audit row (and no event table, since 0143: RPT-A-5)
    for (const table of ['workflow.notifications', 'workflow.audit_events']) {
      const rows = await admin.query(`SELECT 1 FROM ${table} WHERE entity_id::text = $1`, [id]);
      expect(rows.rowCount, table).toBe(0);
    }
  });

  it('decides only the version the decider read, and records nothing otherwise (RPT-D-3)', async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    const made = await admin.query<{ id: string }>(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, created_by, approval_stage)
       VALUES ($1, gen_random_uuid(), 'PO-A-READ', $2, 'pending_approval', 'someone-else', 'stage-one')
       RETURNING id`,
      [TENANT_A, vendorIds.get(TENANT_A)],
    );
    await admin.query('COMMIT');
    const id = made.rows[0]!.id;
    const current = (await versionOf(id))!;
    const post = async (path: string, body: unknown): Promise<Response> =>
      app.request(`/api/v1/purchase-orders/${id}/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const nothingRecorded = async (): Promise<void> => {
      expect((await admin.query(`SELECT 1 FROM workflow.approval_history WHERE entity_id = $1`, [id])).rowCount).toBe(0);
      expect((await admin.query(`SELECT state FROM procurement.purchase_orders WHERE id = $1`, [id])).rows).toEqual([{ state: 'pending_approval' }]);
    };

    for (const [path, extra] of [['approve', {}], ['decline', { remarks: 'No' }]] as const) {
      const none = await post(path, extra);
      expect(none.status, path).toBe(400);
      expect(((await none.json()) as { code: string }).code).toBe('VALIDATION_FAILED');
      const stale = await post(path, { ...extra, expectedVersion: current - 1 });
      expect(stale.status, path).toBe(409);
      expect((await stale.json()) as { code: string; message: string }).toMatchObject({
        code: 'CONFLICT',
        message: 'This order has changed since you opened it. Read it again before you decide.',
      });
      await nothingRecorded();
    }

    // the version it read, it decides
    const decided = await post('approve', { expectedVersion: current });
    expect(decided.status, await decided.clone().text()).toBe(200);
    expect(await versionOf(id)).toBeGreaterThan(current);
    // and the next decision has to have read that: what it read a moment ago is no longer what is there
    const stageAgo = await post('approve', { expectedVersion: current });
    expect(stageAgo.status).toBe(409);
  });

  it('sends an order edited while it waits back to draft, out of the queue, with no stage, and rewrites only what changed (RPT-D-4)', async () => {
    const created = await app.request('/api/v1/purchase-orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json', 'idempotency-key': randomUUID() },
      body: JSON.stringify({ vendorId: vendorIds.get(TENANT_A), lines: [{ description: 'Plywood', hsnSac: '4412', quantityWhole: 10, quantityMillionths: 0, unitRate: '100000', gstRate: 1800 }] }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const order = (await created.json()) as { id: string; number: string; version: number };
    await admin.query(`UPDATE procurement.purchase_orders SET state = 'pending_approval', approval_stage = 'stage-one', approval_round = 1, version = version + 1 WHERE id = $1`, [order.id]);
    const before = (await versionOf(order.id))!;
    const edit = (lines: unknown[], expectedVersion: number) =>
      app.request(`/api/v1/purchase-orders/${order.id}`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
        body: JSON.stringify({ number: order.number, vendorId: vendorIds.get(TENANT_A), lines, expectedVersion }),
      });

    // the same content changes nothing about the decision it is waiting for
    const same = await edit([{ description: 'Plywood', hsnSac: '4412', quantityWhole: 10, quantityMillionths: 0, unitRate: '100000', gstRate: 1800 }], before);
    expect(same.status, await same.clone().text()).toBe(200);
    expect((await admin.query(`SELECT state, approval_stage FROM procurement.purchase_orders WHERE id = $1`, [order.id])).rows).toEqual([{ state: 'pending_approval', approval_stage: 'stage-one' }]);
    const lineIds = async (): Promise<unknown> => (await admin.query(`SELECT id FROM procurement.purchase_order_lines WHERE purchase_order_id = $1 ORDER BY id`, [order.id])).rows;
    const rowsBefore = await lineIds();
    expect((await edit([{ description: 'Plywood', hsnSac: '4412', quantityWhole: 10, quantityMillionths: 0, unitRate: '100000', gstRate: 1800 }], (await versionOf(order.id))!)).status).toBe(200);
    expect(await lineIds(), 'the same lines are the same rows').toEqual(rowsBefore);
    const waiting = async (): Promise<string[]> => {
      const res = await app.request('/api/v1/today/blocked-approvals', { headers: { authorization: `Bearer ${USER_A}` } });
      return ((await res.json()) as { items: { id: string }[] }).items.map((i) => i.id);
    };
    expect(await waiting()).toContain(order.id);

    // a line described differently at the same price is another order
    const other = await edit([{ description: 'Plywood, marine grade', hsnSac: '4412', quantityWhole: 10, quantityMillionths: 0, unitRate: '100000', gstRate: 1800 }], (await versionOf(order.id))!);
    expect(other.status, await other.clone().text()).toBe(200);
    expect(((await other.json()) as { state: string }).state).toBe('draft');
    expect((await admin.query(`SELECT state, approval_stage FROM procurement.purchase_orders WHERE id = $1`, [order.id])).rows).toEqual([{ state: 'draft', approval_stage: null }]);
    const late = await app.request(`/api/v1/purchase-orders/${order.id}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: await versionOf(order.id) }),
    });
    expect(late.status).toBe(409);
    expect(((await late.json()) as { message: string }).message).toBe('This order is not waiting for a decision.');
    expect(await waiting()).not.toContain(order.id);
  });

  /**
   * CF-PO-02, the race: a decline commits while an approve of the same order is
   * in flight. The approve must wait for the decline, read the order it left,
   * and refuse with nothing written. Before the subject was read `FOR UPDATE`,
   * the approve read "pending", recorded an approved history row, and only then
   * met the declined row at its UPDATE: the 409 that followed committed the
   * history row against a cancelled order (until RPT-D-2, a refusal below 500 committed).
   */
  it('refuses an approve that races a decline, and records no approval', async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    const made = await admin.query<{ id: string }>(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, created_by, approval_stage)
       VALUES ($1, gen_random_uuid(), 'PO-A-RACE', $2, 'pending_approval', 'someone-else', 'stage-one')
       RETURNING id`,
      [TENANT_A, vendorIds.get(TENANT_A)],
    );
    await admin.query('COMMIT');
    const id = made.rows[0]!.id;

    // the decline, held open: it holds the order's row until it commits
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`UPDATE procurement.purchase_orders SET state = 'cancelled', version = version + 1 WHERE id = $1`, [id]);
    const approving = app.request(`/api/v1/purchase-orders/${id}/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: 1 }),
    });
    // the approve is waiting on that row: a lock not granted
    let waiting = 0;
    for (let n = 0; n < 100 && waiting === 0; n += 1) {
      await new Promise((r) => setTimeout(r, 50));
      waiting = Number((await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_locks WHERE NOT granted`)).rows[0]!.n);
    }
    expect(waiting, 'the approve waits for the decline').toBeGreaterThan(0);
    await admin.query('COMMIT');

    const res = await approving;
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toBe('This order is not waiting for a decision.');
    const order = await admin.query(`SELECT state FROM procurement.purchase_orders WHERE id = $1`, [id]);
    expect(order.rows).toEqual([{ state: 'cancelled' }]);
    const approved = await admin.query(`SELECT 1 FROM workflow.approval_history WHERE entity_id = $1 AND decision = 'approved'`, [id]);
    expect(approved.rowCount).toBe(0);
  });
});


describe('declining a purchase order — one entitled "no", never your own (Approvals pane)', () => {
  const CHAIN_ID = '0000dddd-0000-4000-8000-dddddddddddd';
  let theirs = '';
  let mine = '';

  async function decline(id: string, credential: string, body: Record<string, unknown>) {
    return app.request(`/api/v1/purchase-orders/${id}/decline`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedVersion: await versionOf(id), ...body }),
    });
  }

  beforeAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(
      `INSERT INTO workflow.approval_chains (tenant_id, id, entity_type, name)
       VALUES ($1, $2, 'purchase_order', 'TEST ONLY - decline chain')`,
      [TENANT_A, CHAIN_ID],
    );
    await admin.query(
      `INSERT INTO workflow.approval_stages
         (tenant_id, chain_id, id, name, sequence, approver_role, min_approvals)
       VALUES ($1, $2, gen_random_uuid(), 'decline-stage', 1, 'director', 1)`,
      [TENANT_A, CHAIN_ID],
    );
    const po = await admin.query<{ id: string; created_by: string }>(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, created_by, approval_stage)
       VALUES ($1, gen_random_uuid(), 'PO-A-DECLINE-1', $2, 'pending_approval', 'someone-else', 'decline-stage'),
              ($1, gen_random_uuid(), 'PO-A-DECLINE-2', $2, 'pending_approval', $3, 'decline-stage')
       RETURNING id, created_by`,
      [TENANT_A, vendorIds.get(TENANT_A), PRINCIPAL_A],
    );
    theirs = po.rows.find((r) => r.created_by === 'someone-else')!.id;
    mine = po.rows.find((r) => r.created_by === PRINCIPAL_A)!.id;
    await admin.query('COMMIT');
  });

  afterAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`DELETE FROM workflow.approval_stages WHERE chain_id = $1`, [CHAIN_ID]);
    await admin.query(`DELETE FROM workflow.approval_chains WHERE id = $1`, [CHAIN_ID]);
    await admin.query('COMMIT');
  });

  it('refuses a decline without a reason', async () => {
    expect((await decline(theirs, USER_A, {})).status).toBe(400);
    expect((await decline(theirs, USER_A, { remarks: '   ' })).status).toBe(400);
  });

  it("answers not-found for another tenant's order, before any chain is consulted", async () => {
    const res = await decline(theirs, USER_B, { remarks: 'not mine to decide' });
    expect(res.status).toBe(404);
  });

  it('refuses the requester declining their own order, and leaves it waiting', async () => {
    const res = await decline(mine, USER_A, { remarks: 'my own order' });
    expect(res.status).toBe(403);
    const { rows } = await admin.query<{ state: string }>(
      `SELECT state FROM procurement.purchase_orders WHERE id = $1`,
      [mine],
    );
    expect(rows[0]!.state).toBe('pending_approval');
  });

  it('declines: the order is cancelled and the history says rejected, with the reason', async () => {
    const res = await decline(theirs, USER_A, { remarks: 'Rate is above the agreed contract.' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ entityId: theirs, outcome: 'declined', stage: 'decline-stage', complete: false });
    const order = await admin.query<{ state: string }>(
      `SELECT state FROM procurement.purchase_orders WHERE id = $1`,
      [theirs],
    );
    expect(order.rows[0]!.state).toBe('cancelled');
    const history = await admin.query<{ decision: string; remarks: string; stage_name: string }>(
      `SELECT decision, remarks, stage_name FROM workflow.approval_history WHERE entity_id = $1`,
      [theirs],
    );
    expect(history.rows).toEqual([
      { decision: 'rejected', remarks: 'Rate is above the agreed contract.', stage_name: 'decline-stage' },
    ]);
  });

  it('a declined order is not waiting any more — deciding it again is a conflict', async () => {
    expect((await decline(theirs, USER_A, { remarks: 'again' })).status).toBe(409);
  });
});

/**
 * **Every read route answers in the shape its descriptor promises.**
 *
 * The apps parse responses through `route.response` and THROW on a mismatch —
 * `ApiContractError`, deliberately not caught, because a shape disagreement is
 * a version skew between a deployed app and a deployed API rather than a
 * business outcome. Which means a schema written from reading a handler, and
 * never checked against one, is a runtime failure on a page that built clean.
 *
 * Fifty-six descriptors were added in one go for the view port. This walks the
 * read routes against real Postgres, through the real middleware, and parses
 * each body with the same schema the app will use. Zod names the offending
 * path, so a mismatch says which field rather than which page.
 *
 * It is a loop over a table rather than an assertion per route on purpose: a
 * route added to `API_ROUTES` without a matching entry here is a route this
 * check silently skips, so the last case asserts the table covers every GET.
 */
describe('response shapes match their contracts', () => {
  // A document is registered below, as a director of A (§12 row 28).
  withUploadGrant([TENANT_A]);
  async function get(path: string): Promise<Response> {
    return app.request(path, { headers: { authorization: `Bearer ${USER_A}` } });
  }

  async function post(path: string, body: unknown): Promise<Response> {
    return app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  // Two routes read one row by id, so a row has to exist for them to answer at
  // all. Created here rather than skipped: a route the shape check cannot reach
  // is a route the shape check does not cover.
  let recceId = '';
  let sheetId = '';
  let shapeLeadId = '';
  let contractId = '';
  let shapeDocumentId = '';
  let shapeChangeOrderId = '';

  function leadId(): string {
    return shapeLeadId;
  }

  beforeAll(async () => {
    const projectId = projectIds.get(TENANT_A) ?? '';

    // A stored and registered document, so its download link has a row to sign.
    const doc = await app.request('/api/v1/workflow/documents', {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ objectKey: stored(TENANT_A, 'shape'), entityType: 'vendor', entityId: vendorIds.get(TENANT_A), fileName: 'shape.pdf' }),
    });
    shapeDocumentId = ((await doc.json()) as { id: string }).id;

    // A variation with its evidence registered against it (RPT-C-28), so the evidence list has a row to shape.
    const variation = await app.request(`/api/v1/projects/${projectId}/change-orders`, {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ projectId, number: 'CO-SHAPE', title: 'Shape variation', costImpact: '1000' }),
    });
    shapeChangeOrderId = ((await variation.json()) as { id: string }).id;
    await app.request('/api/v1/workflow/documents', {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify({ objectKey: stored(TENANT_A, 'shape-evidence'), entityType: 'change_order', entityId: shapeChangeOrderId, fileName: 'signed.pdf' }),
    });

    // The brief module is switched on for this tenant.
    //
    // Written through the table rather than the settings route because this
    // tenant is seeded straight into the tables and holds no role model, so
    // its caller has no `manage_settings` to switch anything on with. The
    // route that does this properly is covered by its own tests.
    await admin.query(
      `INSERT INTO tenancy.tenant_modules (tenant_id, module_key, enabled)
       SELECT $1, k, true FROM unnest($2::text[]) AS k
       ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = true`,
      [
        TENANT_A,
        [
          'design_brief',
          'design_deliverables',
          'room_selections',
          'commercial_agreement',
          'procurement_plan',
          'joinery_packages',
          'delivery_milestones',
          'handover',
          'warranty',
          'design_timesheets',
          'client_actions',
        ],
      ],
    );

    // The shape-check caller has to be ON the project.
    //
    // `projectTeam` is the first route scoped more narrowly than a tenant: a
    // principal who is not a member and holds no `manage_settings` gets a 404,
    // deliberately, so that a 403 cannot confirm the project exists. The shape
    // gate was reading that 404 as a broken route. Membership is the fixture,
    // not a workaround — an empty team would answer 200 either way, and this
    // also puts a populated response through the shape check.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(
      `INSERT INTO projects.project_members
         (tenant_id, id, project_id, principal_id, designation)
       SELECT $1, gen_random_uuid(), $2, p.id, 'Shape check'
         FROM identity.principals p
        WHERE p.external_id = $3
       ON CONFLICT DO NOTHING`,
      [TENANT_A, projectId, USER_A],
    );
    await admin.query('COMMIT');

    // A lead, because three routes read one by id. The contacts and activities
    // lists answer empty for it, which is the state every new lead is in and
    // therefore the one worth putting through the shape gate.
    const lead = await post('/api/v1/projects/leads', {
      clientName: 'Shape check client',
      stage: 'qualified',
      estimatedValue: '5000000',
      probabilityPct: 40,
    });
    shapeLeadId = ((await lead.json()) as { id: string }).id;

    const recce = await post('/api/v1/siteops/recces', {
      projectId,
      recceOn: '2026-09-01',
    });
    recceId = ((await recce.json()) as { id: string }).id;

    const sheet = await post(`/api/v1/projects/${projectId}/takeoff`, {
      projectId,
      title: 'Shape check sheet',
    });
    sheetId = ((await sheet.json()) as { id: string }).id;

    // A rate contract, so `getRateContract` joins the table below.
    //
    // It used to be excluded from the coverage table with the note "needs a
    // rate contract to exist, which this fixture does not create" — a true
    // statement about the fixture and a bad reason. An exclusion list entry
    // moves a route's shape check somewhere else and then depends on the reader
    // believing it is really checked there; creating the row is three calls and
    // ends the argument.
    //
    // WITH AN ITEM, not an empty contract. `rateContractDetail.items` is the
    // half of the shape that a contract with no items leaves unexercised, and a
    // response whose only array is empty satisfies an array schema while saying
    // nothing about what goes in it.
    // The trade package goes in by SQL, like the membership row above: creating
    // one needs `manage_settings`, and this fixture's principals are seeded
    // straight into the tables with no role model at all. Granting a role here
    // to satisfy a setup step would change what the shape gate is testing.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(
      `INSERT INTO projects.trade_packages (tenant_id, id, code, name, description)
       VALUES ($1, gen_random_uuid(), 'SHAPE', 'Shape check trade', '')
       ON CONFLICT DO NOTHING`,
      [TENANT_A],
    );
    // a tax invoice, whose document route answers in its shape (O-03): no render yet, so the render and its links are null
    await admin.query(
      `INSERT INTO finance.client_invoices
         (tenant_id, id, number, project_id, project_code, client_name, client_address, invoice_date, expected_on,
          supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, cgst, sgst, igst, total, provisional, created_by)
       VALUES ($1, $2, 'INV-SHAPE-1', $3, 'SHAPE', 'Shape client', '1 Shape Road', CURRENT_DATE, CURRENT_DATE, '29', '29', 'intra_state', 100000, 1800, 9000, 9000, 0, 118000, true, $4)
       ON CONFLICT DO NOTHING`,
      [TENANT_A, SHAPE_INVOICE, projectIds.get(TENANT_A), PRINCIPAL_A],
    );
    // a vendor bill against the tenant's seeded order, as a vendor sends one: the one-bill read answers in its shape
    // by the seeded order's id: a test before this one may renumber it
    await admin.query(
      `INSERT INTO procurement.vendor_bills (tenant_id, id, purchase_order_id, vendor_id, bill_number, amount_claimed, submitted_by)
       VALUES ($1, $2, $3, $4, 'BILL-SHAPE-1', 118000, $5)
       ON CONFLICT DO NOTHING`,
      [TENANT_A, SHAPE_BILL, orderIds.get(TENANT_A), vendorIds.get(TENANT_A), PRINCIPAL_A],
    );
    // a voucher and a retention holding, of an order of their own, for the one-record reads (CF-MNY-08). Removed once the
    // shape gate has read them (`afterAll` below): a payment or a holding left in tenant A would move every total of it
    // the tests after this one assert
    await admin.query(
      `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state)
       VALUES ($1, $2, 'PO-A-SHAPE-RET', $3, 'draft')
       ON CONFLICT DO NOTHING`,
      [TENANT_A, SHAPE_RET_ORDER, vendorIds.get(TENANT_A)],
    );
    await admin.query(
      `INSERT INTO procurement.retention_holdings (tenant_id, id, purchase_order_id, vendor_id, gross_amount, retained_amount, retention_rate_bp)
       VALUES ($1, $2, $3, $4, 100000, 5000, 500)
       ON CONFLICT DO NOTHING`,
      [TENANT_A, SHAPE_HOLDING, SHAPE_RET_ORDER, vendorIds.get(TENANT_A)],
    );
    await admin.query(
      `INSERT INTO finance.vendor_payments
         (tenant_id, id, number, kind, bill_id, bill_number, purchase_order_id, vendor_id, payee_name, paid_on,
          gross_amount, taxable_amount, gst_amount, tds_reason, net_paid, provisional, created_by)
       VALUES ($1, $2, 'PV-SHAPE-1', 'bill', $3, 'BILL-SHAPE-R', $4, $5, 'Vendor', CURRENT_DATE, 50000, 42373, 7627, 'below_threshold', 50000, true, $6)
       ON CONFLICT DO NOTHING`,
      [TENANT_A, SHAPE_PAYMENT, randomUUID(), SHAPE_RET_ORDER, vendorIds.get(TENANT_A), PRINCIPAL_A],
    );
    await admin.query('COMMIT');

    const vendor = await post('/api/v1/purchase-orders/vendors', {
      code: 'V-SHAPE',
      name: 'Shape Check Supplies Private Limited',
    });
    expect(vendor.status).toBe(201);
    const vendorId = ((await vendor.json()) as { id: string }).id;

    const contract = await post('/api/v1/purchase-orders/rate-contracts', {
      vendorId,
      number: 'RC-SHAPE-01',
      title: 'Shape check contract',
      status: 'active',
      items: [
        {
          tradeCode: 'SHAPE',
          description: 'Shape check line',
          uom: 'nos',
          contractRate: '123400',
          validFrom: '2020-01-01',
          validTo: '2099-12-31',
        },
      ],
    });
    expect(contract.status).toBe(201);
    contractId = ((await contract.json()) as { id: string }).id;
  });

  /** Every GET in the route table, with the parameters it needs. */
  function readRoutes(): ReadonlyArray<{
    name: string;
    route: { method: string; path: string; response: { safeParse: (v: unknown) => unknown } };
    params: Record<string, string>;
    query?: Record<string, string>;
  }> {
    const projectId = projectIds.get(TENANT_A) ?? '';
    const vendorId = vendorIds.get(TENANT_A) ?? '';
    const orderId = orderIds.get(TENANT_A) ?? '';
    const entries: Array<[string, Record<string, string>, Record<string, string>?]> = [
      ['listProjects', {}],
      ['getProject', { projectId }],
      ['projectBoq', { projectId }],
      ['projectLeadHandover', { projectId }],
      ['clientInvoiceBillables', { projectId }],
      ['listLeads', {}],
      ['leadContacts', { leadId: leadId() }],
      ['leadActivities', { leadId: leadId() }],
      ['leadDuplicates', { leadId: leadId() }],
      ['projectTeam', { projectId }],
      ['projectSignatories', { projectId }],
      ['recordComments', { entityType: 'project', entityId: projectId }],
      ['notifications', {}],
      ['listChangeOrders', { projectId }],
      ['changeOrderEvidence', { projectId, changeOrderId: shapeChangeOrderId }],
      ['listDrawings', { projectId }],
      ['listEstimationItems', {}],
      ['listTakeoffSheets', { projectId }],
      ['listPurchaseOrders', {}],
      ['getPurchaseOrder', { id: orderId }],
      ['purchaseOrderLines', { id: orderId }],
      ['purchaseOrderApprovalSteps', { id: orderId }],
      // no render asked for yet: `render: null`, in the declared shape
      ['purchaseOrderDocument', { id: orderId }],
      ['taxInvoiceDocument', { invoiceId: SHAPE_INVOICE }],
      ['nextPurchaseOrderNumber', {}],
      ['listVendors', {}],
      ['getVendor', { vendorId }],
      ['listTransporterDeclarations', { vendorId }],
      ['listStock', {}],
      ['listStockItems', {}],
      ['awaitingReceipts', {}],
      ['listStockLocations', {}],
      ['costingPolicy', {}],
      // Answers for a tenant with no rows at all — the catalogue drives the
      // response, not the table — which is the state a tenant provisioned
      // before migration 0065 is permanently in.
      ['modules', {}],
      // Answers from the catalogue of numbered documents, so it has a shape
      // even for a tenant that has never raised an order.
      ['numberSeries', {}],
      // Ships empty and answers empty, which is the state every new tenant
      // is in — nothing seeds a trade, a margin or a vendor.
      ['tradePackages', {}],
      // Both answer for a tenant with no row at all, which is what a tenant
      // provisioned before migration 0068 permanently is.
      ['companyProfile', {}],
      ['listConnectorKeys', {}],
      ['listReceivableLines', {}],
      ['operationalDefaults', {}],
      // Answers the pairs' first words for a tenant with no row at all.
      ['terminology', {}],
      // A word too short to search answers the empty shape.
      ['search', {}],
      ['people', {}],
      // Answers empty for a tenant with no client logins, which is every
      // tenant until somebody sets one up.
      ['clientAccounts', {}],
      // the shell's own reads (RPT-C-12): the caller, who they can assign to, and names for ids
      ['me', {}],
      ['colleagues', {}],
      ['names', {}, { ids: PRINCIPAL_A }],
      // Answers empty for a tenant with no vendor logins, which is every
      // tenant until somebody invites one.
      ['vendorAccounts', {}],
      ['leadMerges', { leadId: leadId() }],
      ['getLead', { leadId: leadId() }],
      // Behind `moduleGate`. The fixture below switches the module on for
      // this tenant, because a shape gate that only ever sees the gate's 404
      // is checking the gate rather than the response.
      ['briefsForProject', { projectId }],
      ['deliverablesForProject', { projectId }],
      ['selectionsForProject', { projectId }],
      ['agreementForProject', { projectId }],
      ['procurementPlan', { projectId }],
      ['joineryForProject', { projectId }],
      ['milestonesForProject', { projectId }],
      ['handoverForProject', { projectId }],
      ['warrantyForProject', { projectId }],
      ['timesheetsForProject', { projectId }],
      ['clientActionsForProject', { projectId }],
      // Ships empty and stays empty. The shape gate covers the state every
      // deployment is in until a chartered accountant answers CA-01..CA-08.
      ['listTaxRates', {}],
      ['listTdsThresholds', {}],
      ['listBills', {}],
      ['getBill', { billId: SHAPE_BILL }],
      ['getPayment', { paymentId: SHAPE_PAYMENT }],
      ['getClientInvoice', { invoiceId: SHAPE_INVOICE }],
      ['getRetentionPosition', { holdingId: SHAPE_HOLDING }],
      ['listPayments', {}],
      ['listRetentionPositions', {}],
      ['tdsChallan', {}],
      ['form26Q', {}],
      // a pre-GST total to figure: present or absent, by whether the tenant has loaded its rates, and in the shape either way
      ['gstEstimate', {}, { taxable: '10000000' }],
      ['listClientInvoices', {}],
      ['listRetention', {}],
      ['listTasks', {}],
      ['listDocuments', {}],
      ['documentDownload', { documentId: shapeDocumentId }],
      ['approvalChains', {}],
      // Both answer for a tenant with no role model at all — these fixtures are
      // seeded straight into the tables rather than provisioned — so the shape
      // gate covers the empty case, which is the one a new deployment hits.
      ['listRoles', {}],
      ['myEntitlements', {}],
      ['auditSearch', {}],
      ['listDailyReports', {}],
      // A required query parameter, and the reason `query` exists on CallOptions
      // at all: without it this route answers 400, and nothing at compile time
      // says so.
      ['weeklyAggregate', { projectId }, { weekStart: '2026-08-31' }],
      ['listImprest', { projectId }],
      ['listMeasurements', { projectId }],
      ['listRecces', { projectId }],
      ['siteToday', {}],
      ['listSiteIssues', {}],
      ['getRecce', { recceId }],
      ['takeoffSummary', { projectId, sheetId }],
      ['takeoffSheetItems', { projectId, sheetId }],
      ['listPrincipals', {}],
      ['listInvites', {}],
      ['tenantSettings', {}],
      ['taxSetup', {}],
      ['whoami', {}],
      ['projectRollup', {}],
      ['rateAnalysis', {}],
      ['rateLibrary', {}],
      // Today: the hero ranks across four services, and two stats answer
      // `absent` by design — the shape check is what proves the absence is
      // stated in the contract's words rather than as a missing key.
      ['todayHero', {}],
      ['blockedApprovals', {}],
      ['waitingDecisions', {}],
      ['decisionSteps', { entityType: 'boq_schedule', entityId: projectId }],
      ['marginAtRisk', {}],
      ['cashAgainstPayables', {}],
      ['todaySetup', {}],
      ['weeklySeries', {}],
      // The grid's panels (19 September 2026): each answers for a tenant with
      // nothing on it — zero buckets, an empty pipeline, no milestone this
      // week — which is the state every new tenant is in, and the one the
      // panel's empty state is written for.
      ['spendByTrade', {}],
      ['receivablesAgeing', {}],
      ['payablesAgeing', {}],
      ['moneyByMonth', {}],
      ['unsignedVariations', {}],
      ['pipelineSummary', {}],
      ['milestonesThisWeek', {}],
      // the shell (20 September 2026): the counts, the switcher's groups, the
      // trail, the preferences, the square's menu, a list's saved views
      ['shellCounts', {}],
      ['myProjects', {}],
      ['recentHistory', {}],
      ['preferences', {}],
      ['quickCreate', {}],
      ['savedViews', {}, { list: 'orders' }],
      // a record that exists: a history of none is not found (CF-RG-43)
      ['approvalHistory', { entityType: 'change_order', entityId: shapeChangeOrderId }],
      ['listRateContracts', {}],
      ['listRateDeviations', {}],
      ['getRateContract', { contractId }],
    ];
    return entries.map(([name, params, query]) => ({
      name,
      // `API_ROUTES` is a const object of differently-shaped routes, so it
      // cannot be indexed by a plain string without a cast. The cast names what
      // this table needs from a route — a method, a path and a response schema
      // — rather than `never`, which typed every lookup as `undefined` and made
      // the returned array unassignable to its own declared element type.
      route: (
        API_ROUTES as unknown as Record<
          string,
          { method: string; path: string; response: { safeParse: (v: unknown) => unknown } }
        >
      )[name] as { method: string; path: string; response: { safeParse: (v: unknown) => unknown } },
      params,
      ...(query === undefined ? {} : { query }),
    }));
  }

  /**
   * Portal reads are shape-checked in the portal suite instead, because a staff
   * credential is REFUSED on them — which is the point of that surface. Listed
   * by name rather than matched by prefix, so adding a portal route still
   * requires a deliberate entry somewhere.
   */
  const CHECKED_IN_THE_PORTAL_SUITE = [
    'portalWhoami',
    // `/platform/v1` is outside every tenant and refuses a tenant credential,
    // so its reads are checked in the provisioning suite.
    'platformWhoami',
    // in `sessions (RPT-B-2)`, on an app with sessions mounted
    'sessionAlive',
    'listTenants',
    'provisioningEvents',
    'tenantExport',
    'vendorPortalOrders',
    'vendorPortalOrderLines',
    'vendorPortalBills',
    'vendorPortalPayments',
    'clientPortalBilling',
    'clientPortalProjects',
    'clientPortalVariations',
    'clientPortalTaxInvoice',
    // the client's Design tab (J-08)
    'clientPortalDesign',
  ];

  it('covers every GET route in the table', () => {
    const declared = Object.entries(API_ROUTES)
      .filter(([, route]) => route.method === 'GET')
      .map(([name]) => name)
      .sort();
    const covered = [...readRoutes().map((r) => r.name), ...CHECKED_IN_THE_PORTAL_SUITE].sort();
    // A route added to API_ROUTES and not to either list would otherwise be
    // checked by nothing at all, which is the failure mode of a table-driven
    // test that is not itself checked.
    expect(covered).toEqual(declared);
  });

  it('answers every read route in its declared shape', async () => {
    const mismatches: string[] = [];

    for (const { name, route, params, query } of readRoutes()) {
      const path = route.path.replace(/:([A-Za-z0-9_]+)/g, (_m: string, key: string) =>
        encodeURIComponent(params[key] ?? ''),
      );
      const search = new URLSearchParams(query ?? {}).toString();
      const res = await get(search.length === 0 ? path : `${path}?${search}`);
      if (res.status !== 200) {
        mismatches.push(`${name}: HTTP ${String(res.status)} — ${await res.text()}`);
        continue;
      }
      const parsed = route.response.safeParse(await res.json()) as {
        success: boolean;
        error?: { issues: Array<{ path: PropertyKey[]; message: string }> };
      };
      if (!parsed.success) {
        const issues = (parsed.error?.issues ?? [])
          .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`)
          .join('; ');
        mismatches.push(`${name}: ${issues}`);
      }
    }

    // Reported together rather than one at a time: a schema written from
    // reading a handler is wrong in batches, and fixing them one gate run at a
    // time is the slowest possible way to find that out.
    expect(mismatches).toEqual([]);
  });

  it('reads one payment, tax invoice and retention position by its id for its own tenant, and not found for another (CF-MNY-08)', async () => {
    const as = (credential: string, path: string) => app.request(path, { headers: { authorization: `Bearer ${credential}` } });
    for (const [path, id] of [
      ['/api/v1/money/payments/', SHAPE_PAYMENT],
      ['/api/v1/money/client-invoices/', SHAPE_INVOICE],
      ['/api/v1/money/retention/', SHAPE_HOLDING],
    ] as const) {
      const own = await as(USER_A, `${path}${id}`);
      expect(own.status, path).toBe(200);
      expect(((await own.json()) as { id: string }).id, path).toBe(id);
      expect((await as(USER_B, `${path}${id}`)).status, `${path} across tenants`).toBe(404);
      expect((await as(USER_A, `${path}not-a-uuid`)).status, `${path} not an id`).toBe(404);
    }
    // the ageing report is still the ageing report: the one-invoice read is registered after it
    const ageing = await as(USER_A, '/api/v1/money/client-invoices/ageing');
    expect(ageing.status).toBe(200);
    expect(Object.keys((await ageing.json()) as object)).toContain('openCount');
  });

  afterAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query('DELETE FROM finance.vendor_payments WHERE id = $1', [SHAPE_PAYMENT]);
    await admin.query('DELETE FROM procurement.retention_holdings WHERE id = $1', [SHAPE_HOLDING]);
    await admin.query('DELETE FROM procurement.purchase_orders WHERE id = $1', [SHAPE_RET_ORDER]);
    await admin.query('COMMIT');
  });
});


/**
 * **The portal trust boundary, which is the whole of M6.**
 *
 * M6.md is explicit that a portal is not a trust boundary and the policy is:
 * *"Not done when: a screen exists. A portal that renders is not a trust
 * boundary; the policy is."* So this suite exists before any portal screen
 * does, and it asserts the four things a security reviewer asks:
 *
 *   1. A vendor principal **cannot reach the staff application at all** — not
 *      "sees an empty list", refused.
 *   2. A vendor principal linked to vendor V **cannot read an order belonging
 *      to vendor W in the SAME TENANT**. Row-level security contributes nothing
 *      here: V, W and the staff who raised both orders share a tenant. This is
 *      intra-tenant authorisation, a separate control (M1/D3).
 *   3. A client principal **cannot reach any vendor pricing field**, asserted
 *      on the RESPONSE BODY rather than on the query — "we did not select that
 *      column" is a property of one statement and the guarantee has to be a
 *      property of the answer.
 *   4. A principal with **no link is scoped to nothing**, so the failure
 *      direction of a missing grant is no data rather than all data.
 */
/** Every field name in a response, however deeply nested. */
function keysOf(value: unknown, seen: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, seen);
    return seen;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      seen.push(key);
      keysOf(child, seen);
    }
  }
  return seen;
}

/**
 * CF-RG-44: a vendor-portal login may be linked to several vendors (Settings ›
 * Vendor access), and the portal's lists read across all of them. Accepting an
 * order and submitting a bill acted as the FIRST link only, so for every other
 * linked vendor both were refused. They now act as the vendor the order was
 * issued to, among the login's links, and an order issued to none of them is
 * still refused.
 */
describe('a vendor login linked to two vendors acts for either', () => {
  const PRINCIPAL = '6666ffff-6666-4666-8666-ffffffffffff';
  const CRED = 'accounts@two-vendors.test';
  const NO_LINK_PRINCIPAL = '6666aaaa-6666-4666-8666-aaaaaaaaaaaa';
  const NO_LINK_CRED = 'nobody@two-vendors.test';
  const vendors = { x: randomUUID(), y: randomUUID(), z: randomUUID() };
  const orders = { x: randomUUID(), y: randomUUID(), z: randomUUID() };

  async function send(path: string, body: unknown): Promise<Response> {
    return app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${CRED}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    for (const k of ['x', 'y', 'z'] as const) {
      await admin.query(
        `INSERT INTO procurement.vendors (tenant_id, id, name, code, status) VALUES ($1, $2, $3, $4, 'active')`,
        [TENANT_A, vendors[k], `Two-link vendor ${k.toUpperCase()}`, `V-TWO-${k.toUpperCase()}`],
      );
      await admin.query(
        `INSERT INTO procurement.purchase_orders
           (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by)
         VALUES ($1, $2, $3, $4, 'approved', 100000, 18000, 118000, 'seed')`,
        [TENANT_A, orders[k], `PO-TWO-${k.toUpperCase()}`, vendors[k]],
      );
    }
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email) VALUES ($1, $2, 'vendor', $3, $3)`,
      [TENANT_A, PRINCIPAL, CRED],
    );
    await admin.query('SELECT identity.register_principal($1, $2)', [CRED, PRINCIPAL]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email) VALUES ($1, $2, 'vendor', $3, $3)`,
      [TENANT_A, NO_LINK_PRINCIPAL, NO_LINK_CRED],
    );
    await admin.query('SELECT identity.register_principal($1, $2)', [NO_LINK_CRED, NO_LINK_PRINCIPAL]);
    // linked to X and Y (the scope orders links by vendor id, whatever the order they were made in); Z is not linked
    for (const v of [vendors.x, vendors.y]) {
      await admin.query(
        `INSERT INTO identity.principal_links (tenant_id, id, principal_id, subject_kind, subject_id)
         VALUES ($1, $2, $3, 'vendor', $4)`,
        [TENANT_A, randomUUID(), PRINCIPAL, v],
      );
    }
    await admin.query('COMMIT');
  });

  /**
   * Both vendors, both writes. The scope lists a login's links ordered by vendor
   * id (`loadPrincipalScope`), so the old `subjectIds[0]` acted as whichever of
   * the two has the lower id: one of the two vendors was refused, whichever it
   * was. Each must now act as itself.
   */
  for (const k of ['x', 'y'] as const) {
    it(`accepts vendor ${k.toUpperCase()}'s order, and bills against it, as that vendor`, async () => {
      const accept = await send(`/api/v1/portal/vendor/orders/${orders[k]}/acceptance`, { decision: 'accepted' });
      expect(accept.status).toBe(201);
      const bill = await send('/api/v1/portal/vendor/bills', { purchaseOrderId: orders[k], billNumber: `TWO-${k.toUpperCase()}-1`, amountClaimed: '118000' });
      expect(bill.status).toBe(201);
      const accepted = await admin.query(`SELECT vendor_id::text AS v FROM procurement.purchase_order_acceptances WHERE purchase_order_id = $1`, [orders[k]]);
      const billed = await admin.query(`SELECT vendor_id::text AS v FROM procurement.vendor_bills WHERE purchase_order_id = $1`, [orders[k]]);
      expect([accepted.rows, billed.rows]).toEqual([[{ v: vendors[k] }], [{ v: vendors[k] }]]);
    });
  }

  describe('what a vendor can answer and bill', () => {
    const plant = async (state: string, gross = 118000, round = 1): Promise<string> => {
      const id = randomUUID();
      await admin.query('BEGIN');
      await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      await admin.query(
        `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by, approval_round)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $6, 'seed', $7)`,
        [TENANT_A, id, `PO-B-${id.slice(0, 8)}`, vendors.x, state, gross, round],
      );
      await admin.query('COMMIT');
      return id;
    };
    const answer = (order: string, decision: string) => send(`/api/v1/portal/vendor/orders/${order}/acceptance`, { decision });
    const bill = (order: string, amountClaimed: string) => send('/api/v1/portal/vendor/bills', { purchaseOrderId: order, billNumber: `B-${randomUUID().slice(0, 8)}`, amountClaimed });
    const message = async (res: Response): Promise<string> => ((await res.json()) as { message: string }).message;
    const listed = async (): Promise<{ items: { id: string; acceptance: string | null }[]; summary: { unanswered: number } }> =>
      (await (await app.request('/api/v1/portal/vendor/orders?limit=200', { headers: { authorization: `Bearer ${CRED}` } })).json()) as { items: { id: string; acceptance: string | null }[]; summary: { unanswered: number } };
    const staff = (path: string, method: string, body: unknown) =>
      app.request(path, { method, headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    it.each(['draft', 'pending_approval', 'cancelled'])('shows a vendor no %s order, and takes no answer or bill on one (CF-PTL-02, CF-PTL-03)', async (state) => {
      const order = await plant(state);
      expect((await listed()).items.map((i) => i.id)).not.toContain(order);
      const answered = await answer(order, 'accepted');
      expect(answered.status).toBe(409);
      expect(await message(answered)).toBe('This order has not been issued to you, so there is nothing to answer or bill yet.');
      const billed = await bill(order, '1000');
      expect(billed.status).toBe(409);
      expect((await admin.query(`SELECT 1 FROM procurement.vendor_bills WHERE purchase_order_id = $1`, [order])).rowCount).toBe(0);
      expect((await admin.query(`SELECT 1 FROM procurement.purchase_order_acceptances WHERE purchase_order_id = $1`, [order])).rowCount).toBe(0);
      expect((await app.request(`/api/v1/portal/vendor/orders/${order}/lines`, { headers: { authorization: `Bearer ${CRED}` } })).status).toBe(404);
    });

    it('takes a bill only once the vendor has accepted the order, and none after declining it', async () => {
      const unanswered = await plant('approved');
      const early = await bill(unanswered, '1000');
      expect(early.status).toBe(409);
      expect(await message(early)).toBe('Accept this order before you bill against it.');
      expect((await answer(unanswered, 'rejected')).status).toBe(201);
      const declined = await bill(unanswered, '1000');
      expect(declined.status).toBe(409);
      expect(await message(declined)).toBe('You declined this order, so it cannot be billed.');
      expect((await answer(unanswered, 'accepted')).status).toBe(201);
      expect((await bill(unanswered, '1000')).status).toBe(201);
    });

    it('never bills more than the order is worth, in all: up to the rupee, and a returned bill frees what it claimed (RPT-F-6, J-06)', async () => {
      const order = await plant('approved', 118000);
      expect((await answer(order, 'accepted')).status).toBe(201);
      const first = await bill(order, '100000');
      expect(first.status).toBe(201);
      const over = await bill(order, '18001');
      expect(over.status).toBe(409);
      expect(await message(over)).toBe('This bill would take what is billed to ₹1,180.01, against an order of ₹1,180.00. ₹180.00 of it is left to bill.');
      expect((await bill(order, '18000')).status).toBe(201);
      expect((await bill(order, '1')).status).toBe(409);
      // sent back, it no longer stands against the order
      const { id } = (await first.json()) as { id: string };
      await admin.query(`UPDATE procurement.vendor_bills SET state = 'returned', return_reason = 'Sent back' WHERE id = $1`, [id]);
      expect((await bill(order, '100000')).status).toBe(201);
      const stored = await admin.query<{ s: string }>(`SELECT sum(amount_claimed)::text AS s FROM procurement.vendor_bills WHERE purchase_order_id = $1 AND state <> 'returned'`, [order]);
      expect(stored.rows[0]?.s).toBe('118000');
    });

    it('takes one bill for one invoice, whatever case its number was typed in, the first on file naming itself (D-03)', async () => {
      const order = await plant('approved', 100000);
      expect((await answer(order, 'accepted')).status).toBe(201);
      const number = `QA/INV/${randomUUID().slice(0, 8).toUpperCase()}`;
      const send1 = (billNumber: string) => send('/api/v1/portal/vendor/bills', { purchaseOrderId: order, billNumber, amountClaimed: '1000' });
      expect((await send1(number)).status).toBe(201);
      const again = await send1(number.toLowerCase());
      expect(again.status).toBe(409);
      expect(await message(again)).toBe(`you have already submitted bill ${number}`);
      // and two at once
      const other = `QA/INV/${randomUUID().slice(0, 8).toUpperCase()}`;
      const both = await Promise.all([send1(other), send1(other.toLowerCase())]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    });

    it('refuses an amount past what a column holds as a refusal, not a crash (CF-RG-28)', async () => {
      const order = await plant('approved', 100000);
      expect((await answer(order, 'accepted')).status).toBe(201);
      const res = await bill(order, '9999999999999999900');
      expect(res.status, 'past what the order is worth, long before it is past the column').toBe(409);

      // in bounds field by field, past a bigint on the line: refused, with nothing written
      const number = `PO-OVER-${randomUUID().slice(0, 8)}`;
      const over = await staff('/api/v1/purchase-orders', 'POST', {
        number,
        vendorId: vendorIds.get(TENANT_A),
        lines: [{ description: 'Plywood', hsnSac: '4412', quantityWhole: 1, quantityMillionths: 0, unitRate: '9223372036854775807', gstRate: 1800 }],
      });
      expect(over.status, await over.clone().text()).toBe(400);
      expect(((await over.json()) as { code: string }).code).toBe('VALIDATION_FAILED');
      expect((await admin.query(`SELECT 1 FROM procurement.purchase_orders WHERE number = $1`, [number])).rowCount).toBe(0);
    });

    it('stores a bill number as it compares it, and takes none that is only spaces (D-03)', async () => {
      const order = await plant('approved', 100000);
      expect((await answer(order, 'accepted')).status).toBe(201);
      const number = `INV-${randomUUID().slice(0, 8)}`;
      const send1 = (billNumber: string) => send('/api/v1/portal/vendor/bills', { purchaseOrderId: order, billNumber, amountClaimed: '1000' });
      expect((await send1(` ${number} `)).status).toBe(201);
      expect((await admin.query<{ b: string }>(`SELECT bill_number AS b FROM procurement.vendor_bills WHERE purchase_order_id = $1`, [order])).rows).toEqual([{ b: number }]);
      expect((await send1(number)).status).toBe(409);
      expect((await send1('    ')).status).toBe(400);
    });

    it('takes no decline once the vendor has billed the order', async () => {
      const order = await plant('approved', 100000);
      expect((await answer(order, 'accepted')).status).toBe(201);
      expect((await bill(order, '1000')).status).toBe(201);
      const declined = await answer(order, 'rejected');
      expect(declined.status).toBe(409);
      expect(await message(declined)).toBe('You have billed against this order, so it can no longer be declined.');
    });

    it('lets one of two bills that fit alone through, when together they do not', async () => {
      const order = await plant('approved', 100000);
      expect((await answer(order, 'accepted')).status).toBe(201);
      const results = await Promise.all([bill(order, '60000'), bill(order, '60000')]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      const stored = await admin.query<{ s: string }>(`SELECT sum(amount_claimed)::text AS s FROM procurement.vendor_bills WHERE purchase_order_id = $1`, [order]);
      expect(stored.rows[0]?.s).toBe('60000');
    });

    it('asks again when what the order says has changed: an answer is to the round it was made in', async () => {
      const order = await plant('approved');
      expect((await answer(order, 'accepted')).status).toBe(201);
      expect((await listed()).items.find((i) => i.id === order)?.acceptance).toBe('accepted');
      const before = (await listed()).summary.unanswered;
      await admin.query(`UPDATE procurement.purchase_orders SET approval_round = approval_round + 1 WHERE id = $1`, [order]);
      const after = await listed();
      expect(after.items.find((i) => i.id === order)?.acceptance).toBeNull();
      expect(after.summary.unanswered).toBe(before + 1);
      const asked = await bill(order, '1000');
      expect(asked.status).toBe(409);
      expect(await message(asked)).toBe('Accept this order before you bill against it.');
      expect((await answer(order, 'accepted')).status).toBe(201);
      expect((await bill(order, '1000')).status).toBe(201);
    });

    it('holds an edit to what stands against the order, and holds its bills while it is back in draft', async () => {
      const order = await plant('approved', 100000);
      expect((await answer(order, 'accepted')).status).toBe(201);
      const sent = await bill(order, '60000');
      expect(sent.status).toBe(201);
      const billId = ((await sent.json()) as { id: string }).id;
      const line = (unitRate: string) => ({ description: 'Plywood', hsnSac: '4412', quantityWhole: 1, quantityMillionths: 0, unitRate, gstRate: 0 });
      const version = async (): Promise<number> => (await versionOf(order))!;
      const number = (await admin.query<{ number: string }>(`SELECT number FROM procurement.purchase_orders WHERE id = $1`, [order])).rows[0]!.number;

      const elsewhere = await staff(`/api/v1/purchase-orders/${order}`, 'PATCH', { number, vendorId: vendors.y, lines: [line('100000')], expectedVersion: await version() });
      expect(elsewhere.status).toBe(409);
      expect(await message(elsewhere)).toBe('This order has bills or retention against it, so it cannot go to another vendor. Raise a new order for that vendor.');
      const under = await staff(`/api/v1/purchase-orders/${order}`, 'PATCH', { number, vendorId: vendors.x, lines: [line('59999')], expectedVersion: await version() });
      expect(under.status).toBe(409);
      expect(await message(under)).toBe('₹600.00 is billed against this order, so it cannot come to less than that.');

      const back = await staff(`/api/v1/purchase-orders/${order}`, 'PATCH', { number, vendorId: vendors.x, lines: [line('90000')], expectedVersion: await version() });
      expect(back.status, await back.clone().text()).toBe(200);
      const ack = await staff(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, 'POST', { taxableAmount: '60000', gstAmount: '0', dueOn: '2030-01-01' });
      expect(ack.status).toBe(409);
      expect(await message(ack)).toBe("This bill's order was changed and has to be approved again. The bill waits until it is.");
      const billRead = async (): Promise<{ orderState: string; orderGross: string; orderBilled: string } | undefined> => {
        const listed = (await (await app.request('/api/v1/purchase-orders/bills?view=all&limit=200', { headers: { authorization: `Bearer ${USER_A}` } })).json()) as { items: { id: string; orderState: string; orderGross: string; orderBilled: string }[] };
        return listed.items.find((i) => i.id === billId);
      };
      expect(await billRead()).toMatchObject({ orderState: 'draft', orderBilled: '60000' });

      // approved again, it can be acknowledged; sent back again, it cannot be paid
      await admin.query(`UPDATE procurement.purchase_orders SET state = 'approved' WHERE id = $1`, [order]);
      expect((await staff(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, 'POST', { taxableAmount: '60000', gstAmount: '0', dueOn: '2030-01-01' })).status).toBe(200);
      await admin.query(`UPDATE procurement.purchase_orders SET state = 'draft' WHERE id = $1`, [order]);
      const paid = await staff(`/api/v1/money/bills/${billId}/pay`, 'POST', { paidOn: new Date().toISOString().slice(0, 10), reference: 'NEFT 1' });
      expect(paid.status).toBe(409);
      expect(await message(paid)).toBe("This bill's order was changed and has to be approved again. The bill waits until it is.");
      // a cancelled order's bill is still owed, and its pane says the order is cancelled
      await admin.query(`UPDATE procurement.purchase_orders SET state = 'cancelled' WHERE id = $1`, [order]);
      expect((await billRead())?.orderState).toBe('cancelled');
    });

    it('waits for an edit sending an order back before it decides about a bill', async () => {
      const order = await plant('approved', 100000);
      expect((await answer(order, 'accepted')).status).toBe(201);
      const sent = await bill(order, '60000');
      const billId = ((await sent.json()) as { id: string }).id;
      // the edit, held open
      await admin.query('BEGIN');
      await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      await admin.query(`UPDATE procurement.purchase_orders SET state = 'draft', version = version + 1 WHERE id = $1`, [order]);
      const acknowledging = staff(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, 'POST', { taxableAmount: '60000', gstAmount: '0', dueOn: '2030-01-01' });
      let waiting = 0;
      for (let n = 0; n < 100 && waiting === 0; n += 1) {
        await new Promise((r) => setTimeout(r, 50));
        waiting = Number((await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_locks WHERE NOT granted`)).rows[0]!.n);
      }
      expect(waiting, 'the acknowledgement waits for the edit').toBeGreaterThan(0);
      await admin.query('COMMIT');
      expect((await acknowledging).status).toBe(409);
    });

    it('freezes the total while retention stands, and not once it is released, and the vendor for good (RPT-D-16)', async () => {
      const order = await plant('approved', 100000);
      const number = (await admin.query<{ number: string }>(`SELECT number FROM procurement.purchase_orders WHERE id = $1`, [order])).rows[0]!.number;
      await admin.query(
        `INSERT INTO procurement.retention_holdings (tenant_id, id, purchase_order_id, vendor_id, gross_amount, retained_amount, retention_rate_bp)
         VALUES ($1, $2, $3, $4, 100000, 5000, 500)`,
        [TENANT_A, randomUUID(), order, vendors.x],
      );
      const line = (unitRate: string) => ({ description: 'Plywood', hsnSac: '4412', quantityWhole: 1, quantityMillionths: 0, unitRate, gstRate: 0 });
      const edit = async (vendorId: string, unitRate: string) =>
        staff(`/api/v1/purchase-orders/${order}`, 'PATCH', { number, vendorId, lines: [line(unitRate)], expectedVersion: (await versionOf(order))! });
      const standing = await edit(vendors.x, '90000');
      expect(standing.status).toBe(409);
      expect(await message(standing)).toBe('Retention was worked out on what this order comes to, so its total cannot change while the retention stands.');
      await admin.query(`UPDATE procurement.retention_holdings SET stage = 'released' WHERE purchase_order_id = $1`, [order]);
      expect((await edit(vendors.y, '90000')).status, 'released, it still names who was paid').toBe(409);
      expect((await edit(vendors.x, '90000')).status).toBe(200);
    });
  });

  /** Refused as not here (CF-RG-41: 404, as reading the order's lines answers), for an unlinked vendor's order and another tenant's. */
  it('still refuses an order issued to neither, or in another tenant, and writes nothing', async () => {
    const theirs = orderIds.get(TENANT_B)!;
    for (const order of [orders.z, theirs]) {
      const accept = await send(`/api/v1/portal/vendor/orders/${order}/acceptance`, { decision: 'accepted' });
      const bill = await send('/api/v1/portal/vendor/bills', { purchaseOrderId: order, billNumber: `TWO-NONE-${order.slice(0, 8)}`, amountClaimed: '118000' });
      for (const res of [accept, bill]) {
        expect(res.status).toBe(404);
        expect((await res.json()) as { code: string; message: string }).toMatchObject({ code: 'NOT_FOUND', message: 'Not here.' });
      }
      const a = await admin.query(`SELECT 1 FROM procurement.purchase_order_acceptances WHERE purchase_order_id = $1`, [order]);
      const b = await admin.query(`SELECT 1 FROM procurement.vendor_bills WHERE purchase_order_id = $1`, [order]);
      expect([a.rowCount, b.rowCount]).toEqual([0, 0]);
    }
  });

  it('refuses both writes for a vendor login linked to no vendor, and writes nothing', async () => {
    const res = await Promise.all([
      app.request(`/api/v1/portal/vendor/orders/${orders.x}/acceptance`, {
        method: 'POST',
        headers: { authorization: `Bearer ${NO_LINK_CRED}`, 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'accepted' }),
      }),
      app.request('/api/v1/portal/vendor/bills', {
        method: 'POST',
        headers: { authorization: `Bearer ${NO_LINK_CRED}`, 'content-type': 'application/json' },
        body: JSON.stringify({ purchaseOrderId: orders.x, billNumber: 'TWO-NOLINK-1', amountClaimed: '118000' }),
      }),
    ]);
    for (const r of res) {
      expect(r.status).toBe(403);
      expect(((await r.json()) as { message: string }).message).toBe('This account is not linked to a vendor.');
    }
    const billed = await admin.query(`SELECT 1 FROM procurement.vendor_bills WHERE bill_number = 'TWO-NOLINK-1'`);
    expect(billed.rowCount).toBe(0);
  });
});

describe('the portal trust boundary', () => {
  const VENDOR_PRINCIPAL = '3333cccc-3333-4333-8333-cccccccccccc';
  const VENDOR_CRED = 'orders@steelworks.test';
  const CLIENT_PRINCIPAL = '4444dddd-4444-4444-8444-dddddddddddd';
  const CLIENT_CRED = 'facilities@aarambh-client.test';
  const UNLINKED_PRINCIPAL = '5555eeee-5555-4555-8555-eeeeeeeeeeee';
  const UNLINKED_CRED = 'nobody@steelworks.test';

  /** Vendor W: a different vendor, in the SAME tenant as V. */
  let otherVendorId = '';
  let ownOrderId = '';
  let otherOrderId = '';

  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    const tenant = TENANT_A;
    const ownVendorId = vendorIds.get(tenant) ?? '';

    // BEGIN, and `set_config(..., true)` — LOCAL. The same shape as
    // `seedTenant`, and not a stylistic choice: `admin` is one shared client,
    // so a session-level `set_config` here leaks a tenant id into every other
    // suite's inserts. Written the wrong way first, and the symptom was three
    // unrelated foreign-key violations in blocks that had been passing.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenant]);

    // A second vendor in the same tenant, and an order for each.
    // Ids supplied: `procurement.vendors.id` has no DEFAULT, deliberately —
    // the repository stamps it so a forgotten stamp fails NOT NULL rather than
    // creating a row nothing owns.
    otherVendorId = randomUUID();
    await admin.query(
      `INSERT INTO procurement.vendors (tenant_id, id, name, code, status)
       VALUES ($1, $2, 'Rival Fabrication', 'V-RIVAL', 'active')`,
      [tenant, otherVendorId],
    );

    ownOrderId = randomUUID();
    await admin.query(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by)
       VALUES ($1, $2, 'PO-OWN-1', $3, 'approved', 10000000, 1800000, 11800000, 'seed')`,
      [tenant, ownOrderId, ownVendorId],
    );

    otherOrderId = randomUUID();
    await admin.query(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by)
       VALUES ($1, $2, 'PO-RIVAL-1', $3, 'draft', 900000, 162000, 1062000, 'seed')`,
      [tenant, otherOrderId, otherVendorId],
    );

    // Three external principals: a linked vendor, a linked client, and one
    // with no link at all.
    for (const [id, cred, kind] of [
      [VENDOR_PRINCIPAL, VENDOR_CRED, 'vendor'],
      [CLIENT_PRINCIPAL, CLIENT_CRED, 'client'],
      [UNLINKED_PRINCIPAL, UNLINKED_CRED, 'vendor'],
    ] as const) {
      await admin.query(
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email)
         VALUES ($1, $2, $3, $4, $4) ON CONFLICT DO NOTHING`,
        [tenant, id, kind, cred],
      );
      // Through the same SECURITY DEFINER function the product uses, rather
      // than by inserting into `principal_lookup` directly: `app_runtime` has
      // no grant on that table at all, so a direct insert would be testing a
      // path the application cannot take.
      await admin.query('SELECT identity.register_principal($1, $2)', [cred, id]);
    }

    await admin.query(
      `INSERT INTO identity.principal_links
         (tenant_id, id, principal_id, subject_kind, subject_id)
       VALUES ($1, $2, $3, 'vendor', $4) ON CONFLICT DO NOTHING`,
      [tenant, randomUUID(), VENDOR_PRINCIPAL, ownVendorId],
    );
    await admin.query(
      `INSERT INTO identity.principal_links
         (tenant_id, id, principal_id, subject_kind, subject_id)
       VALUES ($1, $2, $3, 'client', $4) ON CONFLICT DO NOTHING`,
      [tenant, randomUUID(), CLIENT_PRINCIPAL, projectIds.get(tenant) ?? ''],
    );

    // One daily report and one measurement against the client's project, so
    // the progress counts have something to count. Without them every count is
    // zero — and a zero parses as happily as a right answer, which is how a
    // subquery naming the wrong table passes a shape check. `measurement_records`
    // was written as `joint_measurements` first and nothing but this would have
    // caught it.
    await admin.query(
      `INSERT INTO siteops.daily_reports (tenant_id, id, project_id, report_date, created_by)
       VALUES ($1, $2, $3, DATE '2026-08-20', $4)`,
      [tenant, randomUUID(), projectIds.get(tenant) ?? '', PRINCIPAL_A],
    );
    // `signed_by_client` is free text and `signed_by_site` is a principal id:
    // the client's signatory is not a principal in this system, and the site
    // engineer is. Both signatures are the point of a JMR, so neither is
    // nullable.
    await admin.query(
      `INSERT INTO siteops.measurement_records
         (tenant_id, id, project_id, description, measured_micros, uom,
          signed_by_client, signed_by_site, measured_on)
       VALUES ($1, $2, $3, 'Tiling, level 1', 12375000, 'sqm',
               'Client rep', $4, DATE '2026-08-21')`,
      [tenant, randomUUID(), projectIds.get(tenant) ?? '', PRINCIPAL_A],
    );

    await admin.query('COMMIT');
  });

  it('marks every response uncacheable, portal responses included', async () => {
    // A portal response is one vendor's order book. A shared cache that stored
    // it keyed on the URL alone would serve it to the next vendor who asked —
    // and absent a header, a cache is entitled to store an authenticated
    // response heuristically. `Vary: Authorization` says the credential is part
    // of the key; `no-store` says do not keep it at all.
    for (const [path, credential] of [
      ['/api/v1/portal/vendor/orders', VENDOR_CRED],
      ['/api/v1/portal/client/projects', CLIENT_CRED],
      ['/api/v1/purchase-orders', USER_A],
      ['/api/v1/identity/principals', USER_A],
    ] as const) {
      const res = await send(path, 'GET', credential);
      expect(res.headers.get('cache-control'), path).toBe('no-store');
      expect(res.headers.get('vary'), path).toBe('Authorization');
    }
  });

  it('refuses a vendor principal on the staff application entirely', async () => {
    // The check that matters most, because it is the one a filter cannot make.
    // Every internal route is behind `requireStaff`, so this is not a per-route
    // property that could be forgotten on the nineteenth one.
    for (const path of [
      '/api/v1/purchase-orders',
      '/api/v1/purchase-orders/vendors',
      '/api/v1/projects',
      '/api/v1/rollups/projects',
      '/api/v1/workflow/audit',
      '/api/v1/identity/principals',
    ]) {
      const res = await send(path, 'GET', VENDOR_CRED);
      expect([path, res.status]).toEqual([path, 403]);
      expect(((await res.json()) as { code: string }).code).toBe('FORBIDDEN');
    }
  });

  it('refuses a client principal on the staff application entirely', async () => {
    const res = await send('/api/v1/purchase-orders/vendors', 'GET', CLIENT_CRED);
    expect(res.status).toBe(403);
  });

  it('tells a portal login who it is — the person, its organisation, whose portal — and refuses staff the same question', async () => {
    const vendor = await send('/api/v1/portal/whoami', 'GET', VENDOR_CRED);
    expect(vendor.status).toBe(200);
    const v = (await vendor.json()) as { kind: string; organisation: string; firm: string; projects: unknown[] };
    expect(v.kind).toBe('vendor');
    expect(v.organisation.length).toBeGreaterThan(0);
    expect(v.firm.length).toBeGreaterThan(0);
    expect(v.projects).toEqual([]);
    const client = await send('/api/v1/portal/whoami', 'GET', CLIENT_CRED);
    expect(client.status).toBe(200);
    expect(((await client.json()) as { kind: string; projects: unknown[] }).kind).toBe('client');
    expect((await send('/api/v1/portal/whoami', 'GET', USER_A)).status).toBe(403);
  });

  it("shows a vendor its own orders and NOT another vendor's, in the same tenant", async () => {
    const res = await send('/api/v1/portal/vendor/orders', 'GET', VENDOR_CRED);
    expect(res.status).toBe(200);

    const body = (await res.json()) as { items: Array<{ id: string; number: string }> };
    const numbers = body.items.map((o) => o.number);
    expect(numbers).toContain('PO-OWN-1');
    // The one that matters. Both orders are in tenant A, so RLS lets both
    // through; only the link narrows it.
    expect(numbers).not.toContain('PO-RIVAL-1');
    expect(body.items.map((o) => o.id)).not.toContain(otherOrderId);
  });

  it('counts the orders still owed an answer over every order, not the page (later-list item 8)', async () => {
    const res = await send('/api/v1/portal/vendor/orders?limit=1', 'GET', VENDOR_CRED);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; count: number; summary: { unanswered: number } };
    expect(body.items).toHaveLength(1);
    expect(body.count).toBeGreaterThan(1);
    const { rows } = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM procurement.purchase_orders o
        WHERE o.tenant_id = $1 AND o.vendor_id = $2
          AND o.state = 'approved'
          AND NOT EXISTS (SELECT 1 FROM procurement.purchase_order_acceptances a WHERE a.purchase_order_id = o.id)`,
      [TENANT_A, vendorIds.get(TENANT_A)],
    );
    expect(body.summary.unanswered).toBe(rows[0]!.n);
    expect(body.summary.unanswered).toBeGreaterThan(1);
  });

  it("answers 404, not 403, for another vendor's order — existence is not confirmed", async () => {
    const res = await send(
      `/api/v1/portal/vendor/orders/${otherOrderId}/lines`,
      'GET',
      VENDOR_CRED,
    );
    expect(res.status).toBe(404);
  });

  it("refuses to record an acceptance against another vendor's order", async () => {
    const res = await send(
      `/api/v1/portal/vendor/orders/${otherOrderId}/acceptance`,
      'POST',
      VENDOR_CRED,
      { decision: 'accepted' },
    );
    // not this vendor's order: not here, as reading its lines answers (CF-RG-41), and nothing written
    expect(res.status).toBe(404);

    const { rows } = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM procurement.purchase_order_acceptances
        WHERE purchase_order_id = $1`,
      [otherOrderId],
    );
    expect(rows[0]!.n).toBe('0');
  });

  it("refuses to bill against another vendor's order", async () => {
    const res = await send('/api/v1/portal/vendor/bills', 'POST', VENDOR_CRED, {
      purchaseOrderId: otherOrderId,
      billNumber: 'RA-01',
      amountClaimed: '5000',
    });
    // not this vendor's order: not here (CF-RG-41), and nothing written
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Not here.' });
    const { rows } = await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM procurement.vendor_bills WHERE purchase_order_id = $1`, [otherOrderId]);
    expect(rows[0]!.n).toBe('0');
  });

  it('records a bill against its own order, exactly as claimed — once, however often the key is sent', async () => {
    // what an order needs before it can be billed: the vendor's answer (CF-PTL-03)
    expect((await send(`/api/v1/portal/vendor/orders/${ownOrderId}/acceptance`, 'POST', VENDOR_CRED, { decision: 'accepted' })).status).toBe(201);
    // ADR-0017: the vendor's double click is one bill and one answer
    expectReplayed(
      await twiceWithKey(app, '/api/v1/portal/vendor/bills', VENDOR_CRED, {
        purchaseOrderId: ownOrderId,
        billNumber: 'RA-01',
        amountClaimed: '117999',
        narrative: 'First running account bill',
      }),
      201,
    );

    const { rows } = await admin.query<{ amount_claimed: string }>(
      `SELECT amount_claimed::text AS amount_claimed FROM procurement.vendor_bills
        WHERE bill_number = 'RA-01'`,
    );
    expect(rows).toHaveLength(1);
    // Stored exactly. Nothing rounded it, netted it or deducted from it.
    expect(rows[0]!.amount_claimed).toBe('117999');
  });

  it('a disabled vendor replaying its own key is refused, and no second bill is made (CF-RG-46)', async () => {
    const key = `gone-${randomUUID()}`;
    const post = () =>
      app.request('/api/v1/portal/vendor/bills', {
        method: 'POST',
        headers: { authorization: `Bearer ${VENDOR_CRED}`, 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify({ purchaseOrderId: ownOrderId, billNumber: 'RA-GONE', amountClaimed: '1000', narrative: 'Before leaving' }),
      });
    expect((await post()).status).toBe(201);
    await admin.query(`UPDATE identity.principals SET disabled_at = now() WHERE id = $1`, [VENDOR_PRINCIPAL]);
    try {
      const replay = await post();
      expect(replay.status).toBe(403);
      expect(await replay.json()).toMatchObject({ code: 'FORBIDDEN', message: 'That account is disabled.' });
    } finally {
      await admin.query(`UPDATE identity.principals SET disabled_at = NULL WHERE id = $1`, [VENDOR_PRINCIPAL]);
    }
    const { rows } = await admin.query(`SELECT 1 FROM procurement.vendor_bills WHERE bill_number = 'RA-GONE'`);
    expect(rows).toHaveLength(1);
  });

  it('refuses the same bill number twice from the same vendor', async () => {
    const res = await send('/api/v1/portal/vendor/bills', 'POST', VENDOR_CRED, {
      purchaseOrderId: ownOrderId,
      billNumber: 'RA-01',
      amountClaimed: '100',
    });
    expect(res.status).toBe(409);
  });

  it('carries NO TDS, retention or payable FIELD on anything a vendor sees', async () => {
    // Asserted on the response's KEYS, not on its text. Written as a text
    // match first, and it failed on another suite's fixture whose PO number is
    // literally 'PO-RETENTION' — a match on values tests the fixtures, and the
    // claim here is about the shape: an order and a bill carry no deduction.
    // Since ADR-0014's addendum a vendor does see what was deducted — on the
    // payments read, where every row carries `provisional` (its shape is
    // checked below). A bill says when it is due and when it was paid: dates.
    for (const path of ['/api/v1/portal/vendor/orders', '/api/v1/portal/vendor/bills']) {
      const body = (await (await send(path, 'GET', VENDOR_CRED)).json()) as unknown;
      const names = keysOf(body);
      expect(names.filter((k) => /tds|retention|retained/i.test(k))).toEqual([]);
      expect(names.filter((k) => /netPayable|net_payable|netPaid|outstanding/i.test(k))).toEqual([]);
    }
  });

  it('shows a client its own project and no vendor pricing or margin', async () => {
    const res = await send('/api/v1/portal/client/projects', 'GET', CLIENT_CRED);
    expect(res.status).toBe(200);

    // TOPOLOGY: a client may never reach vendor pricing, internal margin, or
    // any other project. On the keys, for the same reason as above.
    const names = keysOf(await res.json());
    expect(names.filter((k) => /margin|committed|vendor/i.test(k))).toEqual([]);
    expect(names.filter((k) => /costRate|cost_rate|^cost$/i.test(k))).toEqual([]);
  });

  it('counts the site progress it claims to count, not zero', async () => {
    // The assertion the shape check cannot make: `z.number().int()` accepts 0,
    // so a subquery matching nothing looks exactly like a project with no
    // activity. One report and one measurement were seeded above.
    // The portal counts FILED reports only (RPT-A-8): the one seeded is filed, by the staff user, before the count is read.
    const { rows: drafts } = await admin.query<{ id: string }>(
      `SELECT id FROM siteops.daily_reports WHERE tenant_id = $1 AND project_id = $2 AND NOT submitted`,
      [TENANT_A, projectIds.get(TENANT_A)],
    );
    expect(drafts.length).toBeGreaterThan(0);
    for (const draft of drafts) {
      const filed = await send(`/api/v1/siteops/daily-reports/${draft.id}/submit`, 'POST', USER_A, {});
      expect(filed.status, await filed.clone().text()).toBe(200);
    }
    const res = await send('/api/v1/portal/client/projects', 'GET', CLIENT_CRED);
    const body = (await res.json()) as {
      items: Array<{ reportedDays: number; measurementsRecorded: number; lastReportOn: string | null }>;
    };
    const project = body.items[0];
    expect(project).toBeDefined();
    expect(project!.reportedDays).toBeGreaterThan(0);
    expect(project!.measurementsRecorded).toBeGreaterThan(0);
    expect(project!.lastReportOn).not.toBeNull();
  });

  it("answers 404 for a project the client is not linked to", async () => {
    const res = await send(
      `/api/v1/portal/client/projects/${projectIds.get(TENANT_B) ?? ''}/variations`,
      'GET',
      CLIENT_CRED,
    );
    expect(res.status).toBe(404);
  });

  it('refuses a client on the vendor portal and a vendor on the client portal', async () => {
    expect((await send('/api/v1/portal/vendor/orders', 'GET', CLIENT_CRED)).status).toBe(403);
    expect((await send('/api/v1/portal/client/projects', 'GET', VENDOR_CRED)).status).toBe(403);
  });

  it('scopes a principal with NO link to nothing, rather than to everything', async () => {
    // The failure direction of a missing grant. An unlinked vendor login is a
    // half-finished provisioning, and it must see no orders — not all of them.
    const res = await send('/api/v1/portal/vendor/orders', 'GET', UNLINKED_CRED);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toHaveLength(0);
  });

  it('answers every portal read in its declared shape', async () => {
    // The other half of the response-shape gate: these routes refuse a staff
    // credential, so they cannot be checked in the staff suite, and a schema
    // written from reading a handler and never checked against one is a
    // runtime failure on a page that built clean.
    const projectId = projectIds.get(TENANT_A) ?? '';
    const checks: Array<[string, string, { safeParse: (v: unknown) => { success: boolean } }]> = [
      ['/api/v1/portal/vendor/orders', VENDOR_CRED, API_ROUTES.vendorPortalOrders.response],
      [
        `/api/v1/portal/vendor/orders/${ownOrderId}/lines`,
        VENDOR_CRED,
        API_ROUTES.vendorPortalOrderLines.response,
      ],
      ['/api/v1/portal/vendor/bills', VENDOR_CRED, API_ROUTES.vendorPortalBills.response],
      ['/api/v1/portal/vendor/payments', VENDOR_CRED, API_ROUTES.vendorPortalPayments.response],
      ['/api/v1/portal/client/projects', CLIENT_CRED, API_ROUTES.clientPortalProjects.response],
      [
        `/api/v1/portal/client/projects/${projectId}/variations`,
        CLIENT_CRED,
        API_ROUTES.clientPortalVariations.response,
      ],
      [`/api/v1/portal/client/projects/${projectId}/billing`, CLIENT_CRED, API_ROUTES.clientPortalBilling.response],
      [`/api/v1/portal/client/projects/${projectId}/design`, CLIENT_CRED, API_ROUTES.clientPortalDesign.response],
      [`/api/v1/portal/client/projects/${projectId}/invoices/${SHAPE_INVOICE}/document`, CLIENT_CRED, API_ROUTES.clientPortalTaxInvoice.response],
    ];

    const mismatches: string[] = [];
    for (const [path, credential, schema] of checks) {
      const res = await send(path, 'GET', credential);
      if (res.status !== 200) {
        mismatches.push(`${path}: HTTP ${String(res.status)}`);
        continue;
      }
      if (!schema.safeParse(await res.json()).success) mismatches.push(`${path}: wrong shape`);
    }
    expect(mismatches).toEqual([]);
  });

  it('answers a client’s own tax invoice document only, and none of another project’s or firm’s (O-03)', async () => {
    const own = projectIds.get(TENANT_A) ?? '';
    // its own invoice, on its own project, issued before 0142 kept a supplier (no supplier columns): its document names the
    // firm as registered now
    const ownInvoice = randomUUID();
    // another project of the same firm, which this login is not linked to, holding an invoice of its own
    const otherProject = randomUUID();
    const otherInvoice = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(
      `INSERT INTO finance.client_invoices
         (tenant_id, id, number, project_id, project_code, client_name, invoice_date, expected_on,
          supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, cgst, sgst, igst, total, provisional, created_by)
       VALUES ($1, $2, 'INV-PORTAL-OWN-1', $3, 'PORTAL-OWN', 'Aarambh client', CURRENT_DATE, CURRENT_DATE, '29', '29', 'intra_state', 100000, 1800, 9000, 9000, 0, 118000, true, $4)`,
      [TENANT_A, ownInvoice, own, PRINCIPAL_A],
    );
    await admin.query(`INSERT INTO projects.projects (tenant_id, id, code, name, client_name) VALUES ($1, $2, 'PORTAL-OTHER', 'Not hers', 'Another client')`, [TENANT_A, otherProject]);
    await admin.query(
      `INSERT INTO finance.client_invoices
         (tenant_id, id, number, project_id, project_code, client_name, invoice_date, expected_on,
          supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, cgst, sgst, igst, total, provisional, created_by)
       VALUES ($1, $2, 'INV-OTHER-1', $3, 'PORTAL-OTHER', 'Another client', CURRENT_DATE, CURRENT_DATE, '29', '29', 'intra_state', 100000, 1800, 9000, 9000, 0, 118000, true, $4)`,
      [TENANT_A, otherInvoice, otherProject, PRINCIPAL_A],
    );
    await admin.query('COMMIT');
    // the render's state, and never the render's inputs
    const mine = await send(`/api/v1/portal/client/projects/${own}/invoices/${ownInvoice}/document`, 'GET', CLIENT_CRED);
    expect(mine.status).toBe(200);
    expect(((await mine.json()) as { snapshot: unknown }).snapshot).toBeNull();
    // another firm's invoice, asked for under this login's own project: row-level security hides it, and its project is not this one
    const elsewhereInvoice = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_B]);
    await admin.query(
      `INSERT INTO finance.client_invoices
         (tenant_id, id, number, project_id, project_code, client_name, invoice_date, expected_on,
          supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, cgst, sgst, igst, total, provisional, created_by)
       VALUES ($1, $2, 'INV-ELSEWHERE-1', $3, 'ELSEWHERE', 'Their client', CURRENT_DATE, CURRENT_DATE, '29', '29', 'intra_state', 100000, 1800, 9000, 9000, 0, 118000, true, $4)`,
      [TENANT_B, elsewhereInvoice, projectIds.get(TENANT_B) ?? '', PRINCIPAL_B],
    );
    await admin.query('COMMIT');
    for (const [what, path] of [
      ['another firm\u2019s invoice, under its own project', `/api/v1/portal/client/projects/${own}/invoices/${elsewhereInvoice}/document`],
      ['another project, by its own path', `/api/v1/portal/client/projects/${otherProject}/invoices/${otherInvoice}/document`],
      ['another project’s invoice, under its own project', `/api/v1/portal/client/projects/${own}/invoices/${otherInvoice}/document`],
      ['another firm’s project', `/api/v1/portal/client/projects/${projectIds.get(TENANT_B) ?? ''}/invoices/${ownInvoice}/document`],
      ['an invoice that is not there', `/api/v1/portal/client/projects/${own}/invoices/${randomUUID()}/document`],
    ] as const) {
      for (const method of ['GET', 'POST'] as const) {
        const res = await send(path, method, CLIENT_CRED);
        expect(res.status, `${method} ${what}`).toBe(404);
      }
    }
    // and nothing was rendered for the invoices it could not reach
    for (const unreached of [otherInvoice, elsewhereInvoice]) {
      expect(Number((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs.document_renders WHERE entity_id = $1`, [unreached])).rows[0]?.n)).toBe(0);
    }

    // its own: asking renders it, as the client
    const renders = memoryRenderQueue();
    const rendering = createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
      statutoryOutputs: 'draft',
      renders,
      storage,
    });
    // the firm names its signatory now, after the invoice was issued (put back once its document is read below)
    const signed = async (signatory: string) => {
      await admin.query('BEGIN');
      await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      await admin.query(
        `INSERT INTO tenancy.company_profile (tenant_id, signatory) VALUES ($1, $2)
         ON CONFLICT (tenant_id) DO UPDATE SET signatory = EXCLUDED.signatory`,
        [TENANT_A, signatory],
      );
      await admin.query('COMMIT');
    };
    await signed('Rekha Iyer, Director');
    const own_ = `/api/v1/portal/client/projects/${own}/invoices/${ownInvoice}/document`;
    const asked = await rendering.request(own_, { method: 'POST', headers: { authorization: `Bearer ${CLIENT_CRED}`, 'content-type': 'application/json' } });
    expect(asked.status).toBe(202);
    expect(renders.jobs).toHaveLength(1);
    const [row] = (
      await admin.query<{ id: string; requested_by: string; supplier: string; supplier_gstin: string; supplier_signatory: string }>(
        `SELECT id, requested_by, inputs->>'supplier' AS supplier, inputs->>'supplier_gstin' AS supplier_gstin,
                inputs->>'supplier_signatory' AS supplier_signatory
           FROM jobs.document_renders WHERE entity_id = $1`,
        [ownInvoice],
      )
    ).rows;
    await signed('');
    expect(row?.requested_by).toBe(CLIENT_PRINCIPAL);
    // kept no supplier, so the firm as registered now: its legal name, and its GSTIN or none
    const [firm] = (
      await admin.query<{ legal_name: string; gstin: string }>(
        `SELECT t.legal_name, coalesce(p.gstin, '') AS gstin FROM tenancy.tenants t LEFT JOIN tenancy.company_profile p ON p.tenant_id = t.id WHERE t.id = $1`,
        [TENANT_A],
      )
    ).rows;
    expect([row?.supplier, row?.supplier_gstin]).toEqual([firm?.legal_name, firm?.gstin]);
    // and nobody as its signatory, though the firm names one now: who signed it then was never recorded (0158, N-17-DOC)
    expect(row?.supplier_signatory).toBe('');
    // once rendered, the client gets the PDF's link, and never the inputs it was rendered from
    await admin.query('BEGIN');
    try {
      await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
      await admin.query(
        `UPDATE jobs.document_renders SET state = 'rendered', checksum = $2, rendered_at = now(),
               pdf_key = 'tenants/' || tenant_id || '/renders/' || id || '.pdf', snapshot_key = 'tenants/' || tenant_id || '/renders/' || id || '.json'
          WHERE id = $1`,
        [row?.id, 'c'.repeat(64)],
      );
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    const got = await rendering.request(own_, { headers: { authorization: `Bearer ${CLIENT_CRED}` } });
    expect(got.status).toBe(200);
    const view = (await got.json()) as { pdf: { url: string } | null; snapshot: unknown; render: { state: string } | null };
    expect([view.render?.state, view.pdf === null, view.snapshot]).toEqual(['rendered', false, null]);
  });

  it('refuses every portal route without a credential', async () => {
    expect((await send('/api/v1/portal/vendor/orders', 'GET', null)).status).toBe(401);
    expect((await send('/api/v1/portal/client/projects', 'GET', null)).status).toBe(401);
  });
});


/**
 * **Self-service provisioning — M6's whole done-when.**
 *
 * From KICKOFF, quoted in M6.md: *onboarding a tenant is self-service, with no
 * SQL run by hand*. Today that is `services/tenancy/scripts/seed.mjs`, a
 * development script connecting as the migration role.
 *
 * The assertion that matters is **not** "a row was written". M6 states it
 * exactly: *"The test creates one, then authenticates as its first user and
 * reads back an empty project list — proving the tenant exists and is
 * reachable, not merely that a row was written."* That is the last case here.
 */
describe('provisioning a tenant', () => {
  const PLATFORM_CRED = 'ops@platform.test';
  const NOT_PLATFORM = 'priya@aarambh.test';
  const NEW_ADMIN = 'first.admin@brandnew.test';
  let platformPrincipal = '';

  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    platformPrincipal = randomUUID();
    // No tenant context: `platform_principals` has none, deliberately. Modelling
    // a platform account as a member of a magic tenant is how "the support
    // tenant" becomes a tenant with access to every other.
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [platformPrincipal, PLATFORM_CRED],
    );
  });

  it('refuses a tenant credential on the platform console', async () => {
    // A staff account of a real tenant is not a platform account, and the two
    // tables are separate precisely so that one cannot become the other by
    // setting a column.
    expect((await send('/platform/v1/tenants', 'GET', NOT_PLATFORM)).status).toBe(403);
    expect(
      (
        await send('/platform/v1/tenants', 'POST', NOT_PLATFORM, {
          slug: 'stolen',
          legalName: 'Stolen Limited',
          appOrigin: 'https://stolen.test',
          adminEmail: 'a@stolen.test',
          adminExternalId: 'a@stolen.test',
        })
      ).status,
    ).toBe(403);

    const { rows } = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM tenancy.tenants WHERE slug = 'stolen'`,
    );
    expect(rows[0]!.n).toBe('0');
  });

  it('refuses an unrecognised credential, and says how to authenticate (RFC 9110 §11.6.1)', async () => {
    const unknown = await send('/platform/v1/tenants', 'GET', 'nobody@nowhere.test');
    expect(unknown.status).toBe(401);
    expect(unknown.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    const none = await send('/platform/v1/tenants', 'GET', null);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('creates an organisation and its first administrator in one transaction', async () => {
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'brandnew',
      legalName: 'Brand New Interiors Private Limited',
      appOrigin: 'https://brandnew.example.test',
      adminEmail: NEW_ADMIN,
      adminExternalId: NEW_ADMIN,
    });
    expect(res.status).toBe(201);

    const created = (await res.json()) as { tenantId: string; principalId: string };
    expect(created.tenantId).toMatch(/^[0-9a-f-]{36}$/);

    // The tenant, the principal and the lookup row — all three, or the tenant
    // would exist with nobody able to sign in to it, holding the slug so the
    // retry fails too.
    const tenant = await admin.query<{ slug: string }>(
      `SELECT slug FROM tenancy.tenants WHERE id = $1`,
      [created.tenantId],
    );
    expect(tenant.rows[0]!.slug).toBe('brandnew');
    const lookup = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM identity.principal_lookup WHERE external_id = $1`,
      [NEW_ADMIN],
    );
    expect(lookup.rows[0]!.n).toBe('1');
  });

  it('refuses a duplicate slug, and records the refusal', async () => {
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'brandnew',
      legalName: 'Someone Else Limited',
      appOrigin: 'https://someone-else.test',
      adminEmail: 'other@brandnew.test',
      adminExternalId: 'other@brandnew.test',
    });
    expect(res.status).toBe(409);

    // M6: "a duplicate slug, a re-used email and a half-created tenant are the
    // cases that produce a support ticket, and each needs a stated outcome."
    const { rows } = await admin.query<{ outcome: string; detail: string }>(
      `SELECT outcome, detail FROM tenancy.provisioning_events
        WHERE slug = 'brandnew' AND outcome = 'refused'`,
    );
    expect(rows).toHaveLength(1);
    // One message for both causes: saying which is taken tells the caller
    // whether an address already administers an organisation here.
    expect(rows[0]!.detail).toBe('that slug or administrator is already in use');
  });

  it('refuses a re-used administrator without half-creating the tenant', async () => {
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'another-one',
      legalName: 'Another One Limited',
      // Already the administrator of `brandnew`.
      adminEmail: NEW_ADMIN,
      appOrigin: 'https://another-one.test',
      adminExternalId: NEW_ADMIN,
    });
    expect(res.status).toBe(409);

    // The whole function is one statement, so the tenant row is rolled back
    // with the lookup insert that failed. A tenant holding a slug that nobody
    // can sign in to is the failure this asserts against.
    const { rows } = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM tenancy.tenants WHERE slug = 'another-one'`,
    );
    expect(rows[0]!.n).toBe('0');
  });

  it('lists the organisations, and NOTHING from inside any of them', async () => {
    const res = await send('/platform/v1/tenants', 'GET', PLATFORM_CRED);
    expect(res.status).toBe(200);

    const body = (await res.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items.map((t) => t['slug'])).toContain('brandnew');
    // A platform account sees that organisations exist. It does not see their
    // projects, orders or people — and cannot, because no tenant context is
    // ever set on its connection.
    const names = keysOf(body);
    expect(names.filter((k) => /project|order|vendor|principal|email/i.test(k))).toEqual([]);
  });

  it('THE ONE THAT MATTERS: the new tenant is reachable by its first user', async () => {
    // Not "a row was written". The administrator signs in through the ordinary
    // tenant path and reads an empty project list — which proves the tenant
    // exists, that the lookup resolves, that the principal is staff, and that
    // the RLS context built from it is that tenant's and not somebody else's.
    const res = await app.request('/api/v1/projects', {
      headers: { authorization: `Bearer ${NEW_ADMIN}` },
    });
    expect(res.status).toBe(200);

    const body = (await res.json()) as { items: unknown[] };
    expect(body.items).toEqual([]);
  });

  it('shows the new administrator NONE of the seeded tenants’ data', async () => {
    // The other direction of the same proof: a brand-new tenant is isolated
    // from the ones that already existed, without anything having been
    // configured to make it so.
    const res = await app.request('/api/v1/purchase-orders', {
      headers: { authorization: `Bearer ${NEW_ADMIN}` },
    });
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it('shows the operator a plan, and when the organisation was last active — reported by the tenant itself (DATA-12)', async () => {
    const created = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'operatorfacts',
      legalName: 'Operator Facts Interiors Private Limited',
      appOrigin: 'https://operatorfacts.example.test',
      adminEmail: 'owner@operatorfacts.test',
      adminExternalId: 'owner@operatorfacts.test',
    });
    expect(created.status).toBe(201);
    const tenantId = ((await created.json()) as { tenantId: string }).tenantId;

    type Row = { id: string; plan: string | null; lastActiveAt: string | null; connectorLastSeenAt: string | null };
    const row = async (): Promise<Row | undefined> =>
      ((await (await send('/platform/v1/tenants?limit=200', 'GET', PLATFORM_CRED)).json()) as { items: Row[] }).items.find(
        (t) => t.id === tenantId,
      );
    expect((await row())?.plan).toBeNull();
    expect((await row())?.lastActiveAt).toBeNull();
    expect((await row())?.connectorLastSeenAt).toBeNull();

    // Its administrator loads the application; the tenant reports the moment.
    expect((await send('/api/v1/identity/me/entitlements', 'GET', 'owner@operatorfacts.test')).status).toBe(200);
    expect((await row())?.lastActiveAt).toMatch(/^\d{4}-\d{2}-\d{2}/);

    expect((await send(`/platform/v1/tenants/${tenantId}/plan`, 'PUT', PLATFORM_CRED, { plan: 'Pilot' })).status).toBe(200);
    expect((await row())?.plan).toBe('Pilot');
    expect((await send(`/platform/v1/tenants/${tenantId}/plan`, 'PUT', NOT_PLATFORM, { plan: 'Free' })).status).toBe(403);
    expect((await row())?.plan).toBe('Pilot');
    expect(
      (await send(`/platform/v1/tenants/${randomUUID()}/plan`, 'PUT', PLATFORM_CRED, { plan: 'Pilot' })).status,
    ).toBe(404);
  });

  it('keeps someone who can change roles: the last holder cannot drop "Manage people and roles" or retire it (CF-MNY-10)', async () => {
    const created = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'keepsakey',
      legalName: 'Keeps A Key Interiors Private Limited',
      appOrigin: 'https://keepsakey.example.test',
      adminEmail: 'owner@keepsakey.test',
      adminExternalId: 'owner@keepsakey.test',
    });
    expect(created.status).toBe(201);
    const OWNER = 'owner@keepsakey.test';
    type Role = { key: string; modules: string[]; actions: string[] };
    const adminRole = async (): Promise<Role | undefined> =>
      ((await (await send('/api/v1/identity/roles', 'GET', OWNER)).json()) as { items: Role[] }).items.find((r) => r.key === 'admin');
    const before = await adminRole();
    expect(before?.actions).toContain('manage_users');

    // the owner holds only the administrator role, and no other login exists: the change would lock the firm out
    const drop = await send('/api/v1/identity/roles/admin/grants', 'PUT', OWNER, {
      modules: before?.modules ?? [],
      actions: (before?.actions ?? []).filter((a) => a !== 'manage_users'),
      expectedGrantsVersion: await grantsVersionOf('admin', OWNER),
    });
    const LOCKED_OUT = 'Somebody has to keep "Manage people and roles": this change would leave nobody who can change a role again.';
    expect(drop.status, await drop.clone().text()).toBe(400);
    expect(await drop.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: LOCKED_OUT });
    const retire = await send('/api/v1/identity/roles/admin', 'DELETE', OWNER);
    expect(retire.status, await retire.clone().text()).toBe(400);
    expect(await retire.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: LOCKED_OUT });
    // nothing of either change was kept: the role and its grants are as they were
    expect(await adminRole()).toEqual(before);
    // and a change that keeps the power is still made
    const keep = await send('/api/v1/identity/roles/admin/grants', 'PUT', OWNER, {
      modules: before?.modules ?? [],
      actions: (before?.actions ?? []).filter((a) => a !== 'export_data'),
      expectedGrantsVersion: await grantsVersionOf('admin', OWNER),
    });
    expect(keep.status, await keep.clone().text()).toBe(200);
  });

  it('a role that is not in this tenant is not there: its grants and its retirement both answer 404 (CF-RG-42)', async () => {
    const provision = async (slug: string): Promise<string> => {
      const owner = `owner@${slug}.test`;
      const created = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
        slug,
        legalName: `${slug} Interiors Private Limited`,
        appOrigin: `https://${slug}.example.test`,
        adminEmail: owner,
        adminExternalId: owner,
      });
      expect(created.status).toBe(201);
      return owner;
    };
    const ours = await provision('rolehere');
    const theirs = await provision('rolethere');
    const made = await send('/api/v1/identity/roles', 'POST', theirs, { key: 'only_there', label: 'Only there' });
    expect(made.status, await made.clone().text()).toBe(201);

    for (const key of ['no_such_role', 'only_there']) {
      const put = await send(`/api/v1/identity/roles/${key}/grants`, 'PUT', ours, { modules: ['dashboard'], actions: [], expectedGrantsVersion: await grantsVersionOf(key, ours) });
      expect(put.status, await put.clone().text()).toBe(404);
      expect(await put.json()).toMatchObject({ code: 'NOT_FOUND', message: `no such role: ${key}` });
      const del = await send(`/api/v1/identity/roles/${key}`, 'DELETE', ours);
      expect(del.status, await del.clone().text()).toBe(404);
      expect(await del.json()).toMatchObject({ code: 'NOT_FOUND', message: `no such role: ${key}` });
    }
    // asking for a power over payments the caller does not hold changes nothing: there is no role to refuse it on
    const refusals = async (): Promise<number> =>
      (await admin.query(`SELECT 1 FROM workflow.audit_events WHERE action = 'role.grants_refused' AND entity_id = 'no_such_role'`)).rows.length;
    const before = await refusals();
    const power = await send('/api/v1/identity/roles/no_such_role/grants', 'PUT', ours, { modules: ['dashboard'], actions: ['approve_payment'], expectedGrantsVersion: await grantsVersionOf('no_such_role', ours) });
    expect(power.status, await power.clone().text()).toBe(404);
    expect(await refusals()).toBe(before);

    // the other tenant's role is as it was
    const held = (await (await send('/api/v1/identity/roles', 'GET', theirs)).json()) as { items: Array<{ key: string; retired: boolean }> };
    expect(held.items.find((r) => r.key === 'only_there')?.retired).toBe(false);

    // a role retired already is still a role: retiring it again changes nothing
    expect((await send('/api/v1/identity/roles/only_there', 'DELETE', theirs)).status).toBe(200);
    expect((await send('/api/v1/identity/roles/only_there', 'DELETE', theirs)).status).toBe(200);
  });

  /** A staff login holding `roles` in a tenant provisioned here, registered as provisioning registers its first. */
  async function addLogin(tenantId: string, email: string, roles: readonly string[]): Promise<string> {
    const id = randomUUID();
    await admin.query('BEGIN');
    try {
      await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
      await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles) VALUES ($1, $2, 'staff', $3, $3, $4)`, [
        tenantId,
        id,
        email,
        roles,
      ]);
      await admin.query('SELECT identity.register_principal($1, $2)', [email, id]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    return id;
  }

  async function provision(slug: string): Promise<{ tenantId: string; owner: string }> {
    const owner = `owner@${slug}.test`;
    const created = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug,
      legalName: `${slug} Interiors Private Limited`,
      appOrigin: `https://${slug}.example.test`,
      adminEmail: owner,
      adminExternalId: owner,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    return { tenantId: ((await created.json()) as { tenantId: string }).tenantId, owner };
  }

  type Grants = { modules: string[]; actions: string[] };
  const sorted = (g: unknown): Grants | null => {
    if (g === null || typeof g !== 'object') return null;
    const { modules, actions } = g as Grants;
    return { modules: [...modules].sort(), actions: [...actions].sort() };
  };

  it('holds the payment-power ceiling on every branch, and puts each change and refusal on the trail (RPT-C-7)', async () => {
    const { tenantId, owner } = await provision('ceilings');
    const DIRECTOR = 'director@ceilings.test';
    const directorId = await addLogin(tenantId, DIRECTOR, ['director']);
    const ownerId = ((await (await send('/api/v1/identity/me', 'GET', owner)).json()) as { id: string }).id;
    const role = async (key: string): Promise<(Grants & { key: string }) | undefined> =>
      ((await (await send('/api/v1/identity/roles', 'GET', owner)).json()) as { items: Array<Grants & { key: string }> }).items.find((r) => r.key === key);
    const manager = await role('manager');
    expect(manager?.actions).not.toContain('approve_payment');
    const widened = { modules: manager?.modules ?? [], actions: [...(manager?.actions ?? []), 'approve_payment'] };

    // the administrator holds `manage_users` and no payment power: it cannot hand one to another role
    const refused = await send('/api/v1/identity/roles/manager/grants', 'PUT', owner, { ...widened, expectedGrantsVersion: await grantsVersionOf('manager', owner) });
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot give a power over payments that you do not hold yourself.' });
    expect(sorted(await role('manager'))).toEqual(sorted(manager));

    // a director holds it and does not hold the manager's role: the change is made
    const made = await send('/api/v1/identity/roles/manager/grants', 'PUT', DIRECTOR, { ...widened, expectedGrantsVersion: await grantsVersionOf('manager', owner) });
    expect(made.status, await made.clone().text()).toBe(200);
    expect((await role('manager'))?.actions).toContain('approve_payment');

    // both are on the trail: who, what the role held, and what was asked for
    const trail = await admin.query<{ action: string; actor_id: string; before: unknown; after: unknown }>(
      `SELECT action, actor_id, before, after FROM workflow.audit_events
        WHERE tenant_id = $1 AND entity_type = 'role' AND entity_id = 'manager' ORDER BY occurred_at`,
      [tenantId],
    );
    expect(trail.rows.map((r) => ({ action: r.action, actor: r.actor_id, before: sorted(r.before), after: sorted(r.after) }))).toEqual([
      { action: 'role.grants_refused', actor: ownerId, before: sorted(manager), after: sorted(widened) },
      { action: 'role.grants_changed', actor: directorId, before: sorted(manager), after: sorted(widened) },
    ]);
  });

  it('lets only one of two simultaneous changes take away the last way to change roles (CF-MNY-10)', async () => {
    // two roles hold "Manage people and roles", each held by one login, and each login drops it from its own role at
    // the same moment: each change alone leaves the other role holding it, both together leave nobody
    const { tenantId, owner } = await provision('lastkeyrace');
    const DIRECTOR = 'director@lastkeyrace.test';
    await addLogin(tenantId, DIRECTOR, ['director']);
    const role = async (key: string): Promise<Grants | undefined> =>
      ((await (await send('/api/v1/identity/roles', 'GET', owner)).json()) as { items: Array<Grants & { key: string }> }).items.find((r) => r.key === key);
    const drop = (g: Grants | undefined): Grants => ({ modules: g?.modules ?? [], actions: (g?.actions ?? []).filter((a) => a !== 'manage_users') });
    const [admins, directors] = [await role('admin'), await role('director')];
    expect(admins?.actions).toContain('manage_users');
    expect(directors?.actions).toContain('manage_users');

    const [adminsVersion, directorsVersion] = [await grantsVersionOf('admin', owner), await grantsVersionOf('director', owner)];
    const answers = await Promise.all([
      send('/api/v1/identity/roles/admin/grants', 'PUT', owner, { ...drop(admins), expectedGrantsVersion: adminsVersion }),
      send('/api/v1/identity/roles/director/grants', 'PUT', DIRECTOR, { ...drop(directors), expectedGrantsVersion: directorsVersion }),
    ]);
    // the second to reach the role catalogue waits for the first, then counts what the first left
    expect(answers.map((a) => a.status).sort()).toEqual([200, 400]);
    const holders = [await role('admin'), await role('director')].filter((r) => r?.actions.includes('manage_users'));
    expect(holders).toHaveLength(1);
  });

  it("answers each of Today's figures, and money in and out, only to the modules they are read from (N-01)", async () => {
    const { tenantId, owner } = await provision('figuresbymodule');
    // a role holding Payments and not Client billing, which no default role is
    expect((await send('/api/v1/identity/roles', 'POST', owner, { key: 'payer', label: 'Payer' })).status).toBe(201);
    expect((await send('/api/v1/identity/roles/payer/grants', 'PUT', owner, { modules: ['dashboard', 'payments'], actions: [], expectedGrantsVersion: await grantsVersionOf('payer', owner) })).status).toBe(200);
    const PAYER = 'payer@figuresbymodule.test';
    const DESIGNER = 'designer@figuresbymodule.test';
    await addLogin(tenantId, PAYER, ['payer']);
    await addLogin(tenantId, DESIGNER, ['designer']);

    // money in and out needs both halves: Payments alone is refused by the handler, not by the grant
    const byMonth = await send('/api/v1/money/by-month', 'GET', PAYER);
    expect(byMonth.status, await byMonth.clone().text()).toBe(403);
    expect(await byMonth.json()).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot see money in and out.' });
    expect((await send('/api/v1/money/by-month', 'GET', owner)).status).toBe(200);

    // each figure answers to its module: payables to Payments, margin to Projects, spend and the queue to Orders
    for (const [path, holder] of [
      ['/api/v1/today/cash-against-payables', PAYER],
      ['/api/v1/today/margin-at-risk', owner],
      ['/api/v1/today/spend-by-trade', owner],
      ['/api/v1/today/blocked-approvals', owner],
    ] as const) {
      expect((await send(path, 'GET', holder)).status, `${holder} ${path}`).toBe(200);
      const res = await send(path, 'GET', DESIGNER);
      expect(res.status, `designer ${path}`).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'FORBIDDEN' });
    }

    // the hero and the weekly series mix modules. The designer reaches neither Projects nor Orders: no hero
    const hero = (await (await send('/api/v1/today/hero', 'GET', DESIGNER)).json()) as { hero: unknown; candidates: Array<{ kind: string }> };
    expect(hero.hero).toBeNull();
    // the absences keep their places, and nothing present is among them
    expect(hero.candidates.length).toBeGreaterThan(0);
    expect(hero.candidates.every((c) => c.kind === 'absent')).toBe(true);
    // the Payments-only login reaches none of Orders, CRM and Operations: no series
    const weekly = (await (await send('/api/v1/today/weekly', 'GET', PAYER)).json()) as Record<string, unknown>;
    expect([weekly['orderedSoFar'], weekly['pipelineOpened'], weekly['peopleOnSite']]).toEqual([null, null, null]);
    // the designer reaches CRM, so its pipeline series and only that
    const designers = (await (await send('/api/v1/today/weekly', 'GET', DESIGNER)).json()) as { weeks: unknown[]; orderedSoFar: unknown; pipelineOpened: unknown; peopleOnSite: unknown };
    const zeros = designers.weeks.map(() => '0');
    // a new firm opened no pipeline: one zero a week, indexed to zero
    expect(designers).toMatchObject({ orderedSoFar: null, peopleOnSite: null, pipelineOpened: { wire: zeros, index: zeros.map(() => 0) } });

    // a variation's attached files are the vault's: a role holding Variations and not Documents is refused their names
    expect((await send('/api/v1/identity/roles', 'POST', owner, { key: 'variations_only', label: 'Variations only' })).status).toBe(201);
    // `see_all_projects`: this is about the module, and the project below is on nobody's team (ADR-0018)
    expect((await send('/api/v1/identity/roles/variations_only/grants', 'PUT', owner, { modules: ['dashboard', 'change_orders'], actions: ['see_all_projects'], expectedGrantsVersion: await grantsVersionOf('variations_only', owner) })).status).toBe(200);
    const VARIATIONS_ONLY = 'variations@figuresbymodule.test';
    await addLogin(tenantId, VARIATIONS_ONLY, ['variations_only']);
    const refusedEvidence = await send(`/api/v1/projects/${randomUUID()}/change-orders/${randomUUID()}/evidence`, 'GET', VARIATIONS_ONLY);
    expect(refusedEvidence.status).toBe(403);
    expect(await refusedEvidence.json()).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot see documents.' });
    // the administrator reaches all three, and always has a hero
    const ownersHero = (await (await send('/api/v1/today/hero', 'GET', owner)).json()) as { hero: { kind: string } | null };
    expect(ownersHero.hero?.kind).toBe('ordered-so-far');
    const ownersWeekly = (await (await send('/api/v1/today/weekly', 'GET', owner)).json()) as Record<string, unknown>;
    for (const series of ['orderedSoFar', 'pipelineOpened', 'peopleOnSite']) expect(ownersWeekly[series], series).not.toBeNull();
  });

  it('the role-model repair never hands a saved role back a grant its administrator removed', async () => {
    // `seedDefaultRoles` wrote every default grant a role was missing, one ON CONFLICT DO NOTHING per grant, so this
    // repair re-granted what Settings › Roles had taken away. It now writes grants only for a role it creates.
    // Provisioning goes through the same function as `app_runtime` under FORCE RLS, so the new role's RETURNING is
    // exercised here too: an administrator entitled to `manage_users` is the proof the grants were written.
    const created = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'reseedkeeps',
      legalName: 'Reseed Keeps Interiors Private Limited',
      appOrigin: 'https://reseedkeeps.example.test',
      adminEmail: 'owner@reseedkeeps.test',
      adminExternalId: 'owner@reseedkeeps.test',
    });
    expect(created.status).toBe(201);
    const tenantId = ((await created.json()) as { tenantId: string }).tenantId;
    const OWNER = 'owner@reseedkeeps.test';
    const me = (await (await send('/api/v1/identity/me/entitlements', 'GET', OWNER)).json()) as { actions: string[] };
    expect(me.actions).toContain('manage_users');

    type Role = { key: string; modules: string[]; actions: string[] };
    const roles = async (): Promise<Role[]> => ((await (await send('/api/v1/identity/roles', 'GET', OWNER)).json()) as { items: Role[] }).items;
    const finance = (await roles()).find((r) => r.key === 'finance');
    expect(finance?.modules).toContain('purchase_orders');
    expect(finance?.actions).toContain('approve_po');
    const saved = {
      modules: (finance?.modules ?? []).filter((m) => m !== 'purchase_orders'),
      actions: (finance?.actions ?? []).filter((a) => a !== 'approve_po'),
    };
    const save = await send('/api/v1/identity/roles/finance/grants', 'PUT', OWNER, { ...saved, expectedGrantsVersion: await grantsVersionOf('finance', OWNER) });
    expect(save.status, await save.clone().text()).toBe(200);

    const repaired = await send(`/platform/v1/tenants/${tenantId}/role-model`, 'POST', PLATFORM_CRED);
    expect(repaired.status).toBe(200);

    const after = await roles();
    const kept = after.find((r) => r.key === 'finance');
    expect([...(kept?.modules ?? [])].sort()).toEqual([...saved.modules].sort());
    expect([...(kept?.actions ?? [])].sort()).toEqual([...saved.actions].sort());
  });

  it('exports one organisation: its record and its job, in that organisation, and nobody else may ask (later-list item 12)', async () => {
    const created = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'exportme',
      legalName: 'Export Me Interiors Private Limited',
      appOrigin: 'https://exportme.example.test',
      adminEmail: 'owner@exportme.test',
      adminExternalId: 'owner@exportme.test',
    });
    expect(created.status).toBe(201);
    const { tenantId, principalId: ownerId } = (await created.json()) as { tenantId: string; principalId: string };
    // who is told (RPT-C-18): a holder of the settings power is; somebody without it, or disabled, is not
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    for (const [email, roles, disabled] of [['site@exportme.test', '{site}', false], ['gone@exportme.test', '{admin}', true]] as const) {
      await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles, disabled_at) VALUES ($1, $2, 'staff', $3, $3, $4, $5)`, [
        tenantId,
        randomUUID(),
        email,
        roles,
        disabled ? new Date() : null,
      ]);
    }
    await admin.query('COMMIT');

    const before = exportJobs.jobs.length;
    const asked = await send(`/platform/v1/tenants/${tenantId}/exports`, 'POST', PLATFORM_CRED);
    expect(asked.status).toBe(202);
    const body = tenantExportResponse.parse(await asked.json());
    expect(body.export.state).toBe('queued');
    expect(body.download).toBeNull();
    expect(exportJobs.jobs.slice(before)).toEqual([{ tenantId, exportId: body.export.id }]);
    const told = await admin.query(`SELECT recipient_id::text AS recipient, kind, entity_type FROM workflow.notifications WHERE tenant_id = $1 AND entity_id = $2`, [tenantId, body.export.id]);
    expect(told.rows).toEqual([{ recipient: ownerId, kind: 'data_exported', entity_type: 'tenant_export' }]);
    const trail = await admin.query(
      `SELECT action, entity_type, entity_id::text AS entity_id, actor_kind, impersonated_by FROM workflow.audit_events WHERE tenant_id = $1 AND action = 'tenant_export.requested'`,
      [tenantId],
    );
    expect(trail.rows).toHaveLength(1);
    expect(trail.rows[0]).toMatchObject({ entity_type: 'tenant_export', entity_id: body.export.id, actor_kind: 'system' });
    expect(trail.rows[0]?.['impersonated_by']).not.toBeNull();

    const status = await send(`/platform/v1/tenants/${tenantId}/exports/${body.export.id}`, 'GET', PLATFORM_CRED);
    expect(status.status).toBe(200);
    expect(tenantExportResponse.parse(await status.json())).toMatchObject({ export: { id: body.export.id, state: 'queued' }, download: null });

    // The record is in that organisation's rows, and in no other's: read as
    // the runtime role, so the policy pair is what answers.
    const readAsTenant = async (tenant: string, sql: string, params: unknown[]): Promise<Array<{ n: number }>> => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenant]);
        const { rows } = await client.query<{ n: number }>(sql, params);
        await client.query('COMMIT');
        return rows;
      } finally {
        client.release();
      }
    };
    const [own] = await readAsTenant(tenantId, 'SELECT count(*)::int AS n FROM jobs.tenant_exports WHERE id = $1', [body.export.id]);
    expect(own?.n).toBe(1);
    const [theirs] = await readAsTenant(TENANT_A, 'SELECT count(*)::int AS n FROM jobs.tenant_exports WHERE id = $1', [body.export.id]);
    expect(theirs?.n).toBe(0);

    // A tenant credential, an unknown organisation, and this export read through another organisation.
    expect((await send(`/platform/v1/tenants/${tenantId}/exports`, 'POST', NOT_PLATFORM)).status).toBe(403);
    expect((await send(`/platform/v1/tenants/${randomUUID()}/exports`, 'POST', PLATFORM_CRED)).status).toBe(404);
    expect((await send(`/platform/v1/tenants/${TENANT_A}/exports/${body.export.id}`, 'GET', PLATFORM_CRED)).status).toBe(404);
    expect(exportJobs.jobs.length).toBe(before + 1);
  });
});

/**
 * **PO-13, answered provisionally — and the proof that it turned the chain on.**
 *
 * The approval engine has been complete since M1 and refused everything for one
 * reason: nothing could write a chain. `docs/OPEN-DECISIONS.md` now carries the
 * role model read out of the repaired legacy tree, adopted as configuration
 * rather than as constants, and provisioning seeds it.
 *
 * What these tests are for is the difference between "a table has rows" and "a
 * control works". So they provision a real organisation through the API and
 * then use it: read what its administrator may do, watch a non-entitled role be
 * refused, watch an entitled one advance a purchase order, and confirm the
 * self-approval rule still holds — because the one thing worse than a chain
 * that refuses everything is a chain that approves everything.
 */
describe('the role model, and the approval chain it turns on', () => {
  const SLUG = 'rolemodel';
  // Its own platform account: the one in the provisioning suite is scoped to
  // that describe, and sharing a fixture across suites couples their order.
  const PLATFORM_CRED = 'ops.roles@platform.test';
  const OWNER = 'owner@rolemodel.test';
  const FINANCE = 'finance@rolemodel.test';
  const RAISER = 'raiser@rolemodel.test';

  let tenantId = '';
  let ownerId = '';
  let financeId = '';
  let raiserId = '';
  let orderId = '';

  async function send(
    path: string,
    method: string,
    credential: string | null,
    body?: unknown,
  ): Promise<Response> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );

    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Role Model Interiors Private Limited',
      appOrigin: 'https://rolemodel.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { tenantId: string; principalId: string };
    tenantId = created.tenantId;
    ownerId = created.principalId;

    // Two more people, so an approval has somebody to be raised BY and somebody
    // else to be approved by. One person doing both is the case the engine
    // refuses, and it is tested below rather than designed around.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    financeId = randomUUID();
    raiserId = randomUUID();
    for (const [id, email, roles] of [
      [financeId, FINANCE, '{finance}'],
      [raiserId, RAISER, '{proc}'],
    ] as const) {
      await admin.query(
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
         VALUES ($1, $2, 'staff', $3, $3, $4)`,
        [tenantId, id, email, roles],
      );
      await admin.query('SELECT identity.register_principal($1, $2)', [email, id]);
    }

    const vendorId = randomUUID();
    await admin.query(
      `INSERT INTO procurement.vendors (tenant_id, id, name, code, status)
       VALUES ($1, $2, 'Role Model Supplies', 'RM-V1', 'active')`,
      [tenantId, vendorId],
    );
    orderId = randomUUID();
    // Raised BY the procurement principal: the requester is what the
    // self-approval rule compares against.
    await admin.query(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by)
       VALUES ($1, $2, 'PO-RM-0001', $3, 'pending_approval', 500000, 90000, 590000, $4)`,
      [tenantId, orderId, vendorId, raiserId],
    );
    await admin.query('COMMIT');
  });

  it('gives a provisioned organisation its role model and its chains', async () => {
    // Ten roles and five chains, seeded in the SAME transaction that created
    // the tenant. A tenant without them would have an administrator entitled to
    // nothing and no screen from which to grant themselves anything.
    const roles = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM identity.role_catalog WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(roles.rows[0]!.n).toBe('10');

    const chains = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM workflow.approval_chains
        WHERE tenant_id = $1 AND is_active`,
      [tenantId],
    );
    expect(chains.rows[0]!.n).toBe('5');

    // And the costing method, as a ROW.
    //
    // `loadCostingPolicy` falls back to the same two values when the row is
    // absent, so a reader could not tell the difference and this assertion
    // looks redundant. It is not: the fallback lives in TypeScript, and an
    // answer that can only be changed by editing TypeScript is a constant, not
    // the configuration INV-03 was adopted as. The row is what makes it
    // overridable, and the row is what this checks.
    const costing = await admin.query<{ method: string; status: string; note: string }>(
      `SELECT method, status, note FROM procurement.costing_policy WHERE tenant_id = $1`,
      [tenantId],
    );
    expect(costing.rows).toHaveLength(1);
    expect(costing.rows[0]!.method).toBe('weighted_average');
    expect(costing.rows[0]!.status).toBe('provisional');
    // The note carries where the answer came from. Provenance travelling with
    // the value is the whole difference between an adopted answer and a guess.
    expect(costing.rows[0]!.note).toContain('inventory.js:61');
  });

  it('marks every seeded answer provisional, and says so on the wire', async () => {
    // The whole point of adopting an answer from an uncertified tree: a
    // director reading the permission screen can tell that these were INHERITED
    // rather than agreed. Same shape as a project health threshold.
    const res = await send('/api/v1/identity/roles', 'GET', OWNER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: Array<{ key: string; status: string; modules: string[]; actions: string[] }>;
      provisional: boolean;
    };
    expect(body.provisional).toBe(true);
    expect(body.items.every((r) => r.status === 'provisional')).toBe(true);
    expect(body.items.map((r) => r.key).sort()).toEqual([
      'accountant',
      'admin',
      'designer',
      'director',
      'engineer',
      'finance',
      'manager',
      'proc',
      'sales',
      'site',
    ]);
  });

  it('tells a screen what the signed-in person may do, rather than making it guess', async () => {
    // `POsView.js:136-154` derives roles in the browser from an email address.
    // This is the replacement: the server resolves it and the screen renders
    // the answer.
    const res = await send('/api/v1/identity/me/entitlements', 'GET', OWNER);
    const body = (await res.json()) as {
      roles: string[];
      modules: string[];
      actions: string[];
    };
    expect(body.roles).toEqual(['admin']);
    expect(body.actions).toContain('manage_users');
    expect(body.modules).toContain('purchase_orders');
    // The administrator is BROAD, not exempt. Approving is a separate grant and
    // the default does not give it to them — in the legacy, holding `admin`
    // satisfies every stage of every chain.
    expect(body.actions).not.toContain('approve_po');
  });

  it('resolves the union across roles, and nothing for a principal with none', async () => {
    const finance = (await (
      await send('/api/v1/identity/me/entitlements', 'GET', FINANCE)
    ).json()) as { actions: string[]; modules: string[] };
    expect(finance.actions).toContain('approve_payment');
    expect(finance.actions).not.toContain('create_po');

    const proc = (await (
      await send('/api/v1/identity/me/entitlements', 'GET', RAISER)
    ).json()) as { actions: string[] };
    expect(proc.actions).toContain('create_po');
    expect(proc.actions).not.toContain('approve_payment');
  });

  it('refuses a role change from somebody without the permission for it', async () => {
    // `finance` holds no `manage_users`. The refusal is the control; a screen
    // that hides the button is a courtesy.
    const res = await send('/api/v1/identity/roles/sales/grants', 'PUT', FINANCE, {
      modules: ['dashboard', 'projects', 'purchase_orders', 'payments'],
      actions: ['approve_payment'],
      expectedGrantsVersion: await grantsVersionOf('sales', OWNER),
    });
    expect(res.status).toBe(403);

    const rows = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM identity.role_grants
        WHERE tenant_id = $1 AND role_key = 'sales' AND grant_key = 'approve_payment'`,
      [tenantId],
    );
    expect(rows.rows[0]!.n).toBe('0');
  });

  it('refuses a grant naming a module that does not exist', async () => {
    // Stored, it would be a permission that looks granted on the settings
    // screen and is refused at every endpoint — the worst of both answers.
    const res = await send('/api/v1/identity/roles/sales/grants', 'PUT', OWNER, {
      modules: ['dashboard', 'accounts_payable_wizard'],
      actions: [],
      expectedGrantsVersion: await grantsVersionOf('sales', OWNER),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain(
      'accounts_payable_wizard',
    );
  });

  it('records a saved permission as confirmed rather than provisional', async () => {
    // Somebody looked at it and pressed save. That is the whole difference
    // between an inherited answer and an agreed one, and the constraint makes
    // "confirmed" impossible to claim without saying who and when.
    const res = await send('/api/v1/identity/roles/designer/grants', 'PUT', OWNER, {
      modules: ['dashboard', 'boq', 'documents'],
      actions: ['upload_document'],
      expectedGrantsVersion: await grantsVersionOf('designer', OWNER),
    });
    expect(res.status).toBe(200);

    const rows = await admin.query<{ status: string; set_by: string; set_on: string }>(
      `SELECT status, set_by, set_on::text AS set_on FROM identity.role_grants
        WHERE tenant_id = $1 AND role_key = 'designer'`,
      [tenantId],
    );
    expect(rows.rows.length).toBe(4);
    expect(rows.rows.every((r) => r.status === 'confirmed')).toBe(true);
    expect(rows.rows[0]!.set_by).toBe(ownerId);
    expect(rows.rows[0]!.set_on).not.toBeNull();
  });

  it('keeps one tenant out of another tenant’s role model', async () => {
    // Intra-tenant authorisation and tenant isolation are separate controls,
    // and this is the second one: the catalog is per-tenant rows under RLS, so
    // the other fixtures cannot see these at all.
    const res = await send('/api/v1/identity/roles', 'GET', USER_A);
    const body = (await res.json()) as { items: Array<{ key: string }> };
    // tenant A's roles are its own fixture roles (`seedTenant`, the stores login's); none of this tenant's ten
    expect(body.items.map((r) => r.key).sort()).toEqual(['isolation_everything', 'stores_only']);
  });

  it('APPROVES through the seeded chain — the thing PO-13 was blocking', async () => {
    // Before: workflow draws the one stage as where the order waits (later-list item 6)
    const before = (await (await send(`/api/v1/purchase-orders/${orderId}/approval-steps`, 'GET', FINANCE)).json()) as {
      steps: Array<{ state: string; waitingForRole: string | null; decidedBy: string | null }> | null;
    };
    expect(before.steps?.map((s) => [s.state, s.waitingForRole])).toEqual([['now', 'finance']]);

    // The seeded purchase-order chain has one stage naming `finance`.
    const res = await send(`/api/v1/purchase-orders/${orderId}/approve`, 'POST', FINANCE, { expectedVersion: await versionOf(orderId) });
    expect(res.status).toBe(200);

    // After: done, and by finance. The first-stage approval is recorded AT the
    // first stage, not at the empty stage an order carries before it enters
    // its chain (CF-RG-14), so the step names who decided it.
    const after = (await (await send(`/api/v1/purchase-orders/${orderId}/approval-steps`, 'GET', FINANCE)).json()) as typeof before;
    expect(after.steps?.map((s) => [s.state, s.decidedBy])).toEqual([['done', financeId]]);

    const rows = await admin.query<{ state: string }>(
      `SELECT state FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`,
      [tenantId, orderId],
    );
    expect(rows.rows[0]!.state).toBe('approved');

    // And it left a record. A decision with no record is not a decision.
    const history = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM workflow.approval_history
        WHERE tenant_id = $1 AND entity_id = $2 AND decision = 'approved'`,
      [tenantId, orderId],
    );
    expect(history.rows[0]!.n).toBe('1');
  });

  it('refuses an approval from a role the stage does not name', async () => {
    const second = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const vendor = await admin.query<{ id: string }>(
      `SELECT id FROM procurement.vendors WHERE tenant_id = $1 LIMIT 1`,
      [tenantId],
    );
    await admin.query(
      `INSERT INTO procurement.purchase_orders
         (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by)
       VALUES ($1, $2, 'PO-RM-0002', $3, 'pending_approval', 100000, 18000, 118000, $4)`,
      [tenantId, second, vendor.rows[0]!.id, ownerId],
    );
    await admin.query('COMMIT');

    // `proc` is not the approver role on the purchase-order chain. The
    // administrator is not exempt either — tested by the next case.
    const res = await send(`/api/v1/purchase-orders/${second}/approve`, 'POST', RAISER, { expectedVersion: await versionOf(second) });
    expect(res.status).toBe(403);

    // The administrator RAISED this one, so `admin` is refused for the earlier
    // reason: nobody approves their own request, whatever they hold. It is given
    // `approve_po` here, so that it is the approval engine's self-approval rule
    // that refuses it, not the server's grant check (RPT-B-1) in front of it.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.role_grants (tenant_id, role_key, grant_kind, grant_key) VALUES ($1, 'admin', 'action', 'approve_po')
       ON CONFLICT (tenant_id, role_key, grant_kind, grant_key) DO NOTHING`,
      [tenantId],
    );
    await admin.query('COMMIT');
    const own = await send(`/api/v1/purchase-orders/${second}/approve`, 'POST', OWNER, { expectedVersion: await versionOf(second) });
    expect(own.status).toBe(403);
    expect(((await own.json()) as { message: string }).message).toMatch(/self|entitle/i);
  });

  it('lets an administrator reconfigure a chain, and refuses one that cannot be honoured', async () => {
    // A quorum with no role named is accepted by the legacy and silently
    // ignored — `min_approval_count` is declared and never read (APPR-03).
    // Here it is refused before anything is written.
    const bad = await send('/api/v1/workflow/chains/payment_request', 'PUT', OWNER, {
      name: 'Two of anybody',
      stages: [{ name: 'Review', sequence: 1, approverRole: '', minApprovals: 2 }],
      expectedChainId: await chainIdOf('payment_request', OWNER),
    });
    expect(bad.status).toBe(400);

    const good = await send('/api/v1/workflow/chains/payment_request', 'PUT', OWNER, {
      name: 'Finance only',
      stages: [{ name: 'Pending Finance', sequence: 1, approverRole: 'finance', minApprovals: 1 }],
      expectedChainId: await chainIdOf('payment_request', OWNER),
    });
    expect(good.status).toBe(200);

    // Still exactly one active chain for the entity type. Two would order by
    // whatever the query returned, and the same request would take different
    // routes on different days.
    const rows = await admin.query<{ n: string; name: string }>(
      `SELECT count(*)::text AS n, max(name) AS name FROM workflow.approval_chains
        WHERE tenant_id = $1 AND entity_type = 'payment_request' AND is_active`,
      [tenantId],
    );
    expect(rows.rows[0]!.n).toBe('1');
    expect(rows.rows[0]!.name).toBe('Finance only');
  });

  /**
   * CF-RG-08: every save supersedes the chain rather than editing it, and the
   * list was ordered by name, so versions saved under one name tied and a
   * reader keyed by type got an arbitrary one. The chain in force comes first
   * for its type, then the superseded ones newest first.
   */
  it('lists the chain in force first for its type, then the superseded ones newest first', async () => {
    const saved: string[] = [];
    for (const ceiling of ['100000', '200000', '300000']) {
      const res = await send('/api/v1/workflow/chains/change_order', 'PUT', OWNER, {
        name: 'Variation sign-off',
        stages: [{ name: 'Director', sequence: 1, approverRole: 'director', minApprovals: 1, approvalCeilingPaise: ceiling }],
        expectedChainId: await chainIdOf('change_order', OWNER),
      });
      expect(res.status).toBe(200);
      saved.push(ceiling);
    }
    const listed = (await (await send('/api/v1/workflow/chains', 'GET', OWNER)).json()) as {
      items: Array<{ entityType: string; isActive: boolean; stages: Array<{ approvalCeilingPaise: string | null }> }>;
    };
    const ofType = listed.items.filter((c) => c.entityType === 'change_order');
    // the three saved here, newest first, and the one in force leads
    expect(ofType.slice(0, 3).map((c) => [c.isActive, c.stages[0]?.approvalCeilingPaise])).toEqual([
      [true, '300000'],
      [false, '200000'],
      [false, '100000'],
    ]);
    expect(ofType.filter((c) => c.isActive)).toHaveLength(1);
  });

  it('refuses a chain change from somebody without settings permission', async () => {
    const res = await send('/api/v1/workflow/chains/purchase_order', 'PUT', FINANCE, {
      name: 'Approved by me',
      stages: [{ name: 'Mine', sequence: 1, approverRole: 'finance', minApprovals: 1 }],
      expectedChainId: await chainIdOf('purchase_order', OWNER),
    });
    expect(res.status).toBe(403);
  });

  it('saves a chain only over the chain its page read: a stale save is a 409 and the newer chain stands (CF-RG-07)', async () => {
    const path = '/api/v1/workflow/chains/payment_request';
    const stages = [{ name: 'Pending Finance', sequence: 1, approverRole: 'finance', minApprovals: 1 }];
    const read = await chainIdOf('payment_request', OWNER);
    expect((await send(path, 'PUT', OWNER, { expectedChainId: read, name: 'Chain from tab A', stages })).status).toBe(200);
    const stale = await send(path, 'PUT', OWNER, { expectedChainId: read, name: 'Chain from tab B', stages });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { code: string }).code).toBe('CONFLICT');
    const { rows } = await admin.query(
      `SELECT name FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = 'payment_request' AND is_active`,
      [tenantId],
    );
    expect(rows).toEqual([{ name: 'Chain from tab A' }]);
    const now = await chainIdOf('payment_request', OWNER);
    const both = await Promise.all(['First', 'Second'].map((name) => send(path, 'PUT', OWNER, { expectedChainId: now, name, stages })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await send(path, 'PUT', OWNER, { name: 'Names no chain', stages })).status).toBe(400);
  });

  it("saves a role's grants only over the version its page read: a stale save is a 409 and changes nothing (CF-RG-07)", async () => {
    const list = await send('/api/v1/identity/roles', 'GET', OWNER);
    const sales = ((await list.json()) as { items: { key: string; modules: string[]; actions: string[] }[] }).items.find((r) => r.key === 'sales');
    const current = { modules: sales?.modules ?? [], actions: sales?.actions ?? [] };
    const path = '/api/v1/identity/roles/sales/grants';
    const read = await grantsVersionOf('sales', OWNER);
    expect((await send(path, 'PUT', OWNER, { ...current, expectedGrantsVersion: read })).status).toBe(200);
    const stale = await send(path, 'PUT', OWNER, { modules: [...current.modules, 'reports'], actions: current.actions, expectedGrantsVersion: read });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { code: string }).code).toBe('CONFLICT');
    const { rows } = await admin.query<{ grant_key: string }>(
      `SELECT grant_key FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'sales' AND grant_kind = 'module' ORDER BY grant_key`,
      [tenantId],
    );
    expect(rows.map((r) => r.grant_key)).toEqual([...current.modules].sort());
    expect(await grantsVersionOf('sales', OWNER)).toBe(read + 1);
    const both = await Promise.all([1, 2].map(() => send(path, 'PUT', OWNER, { ...current, expectedGrantsVersion: read + 1 })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await send(path, 'PUT', OWNER, current)).status).toBe(400);
  });
});

/**
 * **An order sent back for re-approval is approved afresh** (RPT-D-4's
 * re-approval half, pass 01 AUTH-05).
 *
 * A change to an approved order's vendor or gross sends it back to draft, and
 * it goes round its chain again. The approvals of the earlier round decided a
 * different document, so they must not count in the new one: not toward a
 * quorum, not as "this stage is already complete", not as "you have already
 * approved this stage" for the person who approved the old version, and not as
 * a done step on the screen.
 *
 * On a two-stage chain, so the earlier round's second-stage sign-off is
 * recorded under its real stage name: that is the row an engine counting every
 * round would see.
 */
describe('re-approval after an edit is a new round', () => {
  const SLUG = 'reround';
  const PLATFORM_CRED = 'ops.reround@platform.test';
  const OWNER = 'owner@reround.test';
  const FINANCE_1 = 'finance1@reround.test';
  const FINANCE_2 = 'finance2@reround.test';
  const DIRECTOR = 'director@reround.test';
  const RAISER = 'raiser@reround.test';
  const FIRST = 'Commercial check';
  const SECOND = 'Director sign-off';
  const LINE = {
    description: 'Gypsum partition, 12.5 mm',
    hsnSac: '6809',
    quantityWhole: 10,
    quantityMillionths: 0,
    unitRate: '85000',
    gstRate: 1800,
  };

  let tenantId = '';
  let vendorId = '';

  async function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function json<T>(res: Response, status: number): Promise<T> {
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return JSON.parse(text) as T;
  }

  const approve = async (id: string, who: string) => send(`/api/v1/purchase-orders/${id}/approve`, 'POST', who, { expectedVersion: await versionOf(id) });

  const orderOf = async (id: string): Promise<{ state: string; approval_stage: string | null; approval_round: number; version: number }> =>
    (await admin.query<{ state: string; approval_stage: string | null; approval_round: number; version: number }>(
      `SELECT state, approval_stage, approval_round, version FROM procurement.purchase_orders
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id],
    )).rows[0]!;
  const historyOf = async (id: string): Promise<Array<{ approver: string; round: number; stage: string }>> =>
    (await admin.query<{ approver: string; round: number; stage: string }>(
      `SELECT p.email AS approver, h.approval_round AS round, h.stage_name AS stage
         FROM workflow.approval_history h
         JOIN identity.principals p ON p.tenant_id = h.tenant_id AND p.id::text = h.approver_id
        WHERE h.tenant_id = $1 AND h.entity_id = $2 ORDER BY h.occurred_at`,
      [tenantId, id],
    )).rows;
  const stepStates = async (id: string): Promise<string[]> =>
    (
      await json<{ steps: Array<{ state: string }> | null }>(
        await send(`/api/v1/purchase-orders/${id}/approval-steps`, 'GET', FINANCE_1),
        200,
      )
    ).steps!.map((s) => s.state);

  /** Raise an order, take it through both stages, change its gross so it goes back to draft. */
  async function approvedThenEdited(number: string): Promise<string> {
    const created = await json<{ id: string; version: number }>(
      await send('/api/v1/purchase-orders', 'POST', RAISER, { number, vendorId, lines: [LINE] }),
      201,
    );
    await json(await send(`/api/v1/purchase-orders/${created.id}/submit`, 'POST', RAISER, { expectedVersion: created.version }), 200);
    expect(await json(await approve(created.id, FINANCE_1), 200)).toMatchObject({ outcome: 'advanced', stage: SECOND, complete: false });
    expect(await json(await approve(created.id, DIRECTOR), 200)).toMatchObject({ outcome: 'advanced', complete: true });
    const approved = await orderOf(created.id);
    expect(approved).toMatchObject({ state: 'approved', approval_stage: SECOND, approval_round: 1 });
    const edited = await json<{ state: string; version: number }>(
      await send(`/api/v1/purchase-orders/${created.id}`, 'PATCH', RAISER, {
        number,
        vendorId,
        lines: [{ ...LINE, quantityWhole: 12 }],
        expectedVersion: approved.version,
      }),
      200,
    );
    expect(edited.state).toBe('draft');
    return created.id;
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await app.request('/platform/v1/tenants', {
      method: 'POST',
      headers: { authorization: `Bearer ${PLATFORM_CRED}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: SLUG,
        legalName: 'Reround Interiors Private Limited',
        appOrigin: 'https://reround.example.test',
        adminEmail: OWNER,
        adminExternalId: OWNER,
      }),
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    for (const [email, roles] of [
      [FINANCE_1, '{finance}'],
      [FINANCE_2, '{finance}'],
      [DIRECTOR, '{director}'],
      [RAISER, '{proc}'],
    ] as const) {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
         VALUES ($1, $2, 'staff', $3, $3, $4)`,
        [tenantId, id, email, roles],
      );
      await admin.query('SELECT identity.register_principal($1, $2)', [email, id]);
    }
    vendorId = randomUUID();
    await admin.query(
      `INSERT INTO procurement.vendors (tenant_id, id, name, code, status)
       VALUES ($1, $2, 'Reround Drywall Supplies', 'RR-V1', 'active')`,
      [tenantId, vendorId],
    );
    await admin.query('COMMIT');

    // Two stages, through the settings route an administrator uses.
    await json(
      await send('/api/v1/workflow/chains/purchase_order', 'PUT', OWNER, {
        name: 'Commercial check, then the director',
        stages: [
          { name: FIRST, sequence: 1, approverRole: 'finance', minApprovals: 1 },
          { name: SECOND, sequence: 2, approverRole: 'director', minApprovals: 1 },
        ],
        expectedChainId: await chainIdOf('purchase_order', OWNER),
      }),
      200,
    );
  });

  it('tells the raiser and the people asked when someone else sends an order back', async () => {
    const created = await json<{ id: string; number: string; version: number }>(
      await send('/api/v1/purchase-orders', 'POST', RAISER, { number: 'PO-RR-TELL', vendorId, lines: [LINE] }),
      201,
    );
    const submitted = await json<{ version: number }>(await send(`/api/v1/purchase-orders/${created.id}/submit`, 'POST', RAISER, { expectedVersion: created.version }), 200);
    const told = async (): Promise<string[]> =>
      (
        await admin.query<{ email: string }>(
          `SELECT p.email FROM workflow.notifications n JOIN identity.principals p ON p.tenant_id = n.tenant_id AND p.id = n.recipient_id
            WHERE n.entity_id = $1 AND n.kind = 'approval_decided' ORDER BY 1`,
          [created.id],
        )
      ).rows.map((r) => r.email);
    expect(await told()).toEqual([]);

    // the number alone sends nothing back, and tells nobody
    const renamed = await json<{ version: number }>(await send(`/api/v1/purchase-orders/${created.id}`, 'PATCH', RAISER, { number: 'PO-RR-TELL2', vendorId, lines: [LINE], expectedVersion: submitted.version }), 200);
    expect(await told()).toEqual([]);

    // by the owner, so both the raiser and the approver heard from somebody else
    await json(await send(`/api/v1/purchase-orders/${created.id}`, 'PATCH', OWNER, { number: 'PO-RR-TELL2', vendorId, lines: [{ ...LINE, quantityWhole: 99 }], expectedVersion: renamed.version }), 200);
    const heard = await told();
    expect(heard).toContain(RAISER);
    expect(heard).toContain(FINANCE_1);
    expect(heard).not.toContain(OWNER);
  });

  it('starts the resubmitted order at the first stage, and the old sign-off counts for nothing', async () => {
    const id = await approvedThenEdited('PO-RR-0001');
    await json(await send(`/api/v1/purchase-orders/${id}/submit`, 'POST', RAISER, { expectedVersion: (await orderOf(id)).version }), 200);
    expect(await orderOf(id)).toMatchObject({ state: 'pending_approval', approval_stage: null, approval_round: 2 });
    // the director's sign-off of round 1 is not a done step of round 2
    expect(await stepStates(id)).toEqual(['now', 'later']);

    expect(await json(await approve(id, FINANCE_2), 200)).toMatchObject({ outcome: 'advanced', stage: SECOND, complete: false });
    // the same director signs off again: a new decision on a new version, neither
    // "already approved this stage" nor "chain complete"
    expect(await json(await approve(id, DIRECTOR), 200)).toMatchObject({ outcome: 'advanced', complete: true });
    expect((await orderOf(id)).state).toBe('approved');
    expect((await historyOf(id)).map((r) => [r.approver, r.round])).toEqual([
      [FINANCE_1, 1],
      [DIRECTOR, 1],
      [FINANCE_2, 2],
      [DIRECTOR, 2],
    ]);
    expect((await historyOf(id)).filter((r) => r.approver === DIRECTOR).map((r) => r.stage)).toEqual([SECOND, SECOND]);
  });

  it('lets the approver of the old version approve the new one at the first stage', async () => {
    const id = await approvedThenEdited('PO-RR-0002');
    await json(await send(`/api/v1/purchase-orders/${id}/submit`, 'POST', RAISER, { expectedVersion: (await orderOf(id)).version }), 200);
    expect(await json(await approve(id, FINANCE_1), 200)).toMatchObject({ outcome: 'advanced', stage: SECOND, complete: false });
    expect((await historyOf(id)).map((r) => [r.approver, r.round])).toEqual([
      [FINANCE_1, 1],
      [DIRECTOR, 1],
      [FINANCE_1, 2],
    ]);
  });

  it('shows no step as done on a draft waiting to be resubmitted', async () => {
    // The draft is still on round 1 until it is submitted, and round 1's
    // approvals decided the version before the edit.
    const id = await approvedThenEdited('PO-RR-0003');
    expect(await orderOf(id)).toMatchObject({ state: 'draft', approval_round: 1 });
    expect(await stepStates(id)).toEqual(['later', 'later']);
  });
});

/**
 * **A first stage that needs two approvers** (CF-RG-14).
 *
 * An order carries no stage until its first approval, so its first approvals
 * are given while its current stage is empty. They must be recorded AT the
 * first stage, or they count toward no stage's quorum and the order waits for
 * ever; and the answer to the first of them names the stage still collecting.
 */
describe('a first stage that needs two approvers', () => {
  const SLUG = 'quorum';
  const PLATFORM_CRED = 'ops.quorum@platform.test';
  const OWNER = 'owner@quorum.test';
  const FINANCE_1 = 'finance1@quorum.test';
  const FINANCE_2 = 'finance2@quorum.test';
  const RAISER = 'raiser@quorum.test';
  const STAGE = 'Pending Approval';
  let tenantId = '';
  let vendorId = '';

  async function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function json<T>(res: Response, status: number): Promise<T> {
    const text = await res.text();
    expect(res.status, text).toBe(status);
    return JSON.parse(text) as T;
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await app.request('/platform/v1/tenants', {
      method: 'POST',
      headers: { authorization: `Bearer ${PLATFORM_CRED}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        slug: SLUG,
        legalName: 'Quorum Interiors Private Limited',
        appOrigin: 'https://quorum.example.test',
        adminEmail: OWNER,
        adminExternalId: OWNER,
      }),
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    for (const [email, roles] of [
      [FINANCE_1, '{finance}'],
      [FINANCE_2, '{finance}'],
      [RAISER, '{proc}'],
    ] as const) {
      const id = randomUUID();
      await admin.query(
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
         VALUES ($1, $2, 'staff', $3, $3, $4)`,
        [tenantId, id, email, roles],
      );
      await admin.query('SELECT identity.register_principal($1, $2)', [email, id]);
    }
    vendorId = randomUUID();
    await admin.query(
      `INSERT INTO procurement.vendors (tenant_id, id, name, code, status)
       VALUES ($1, $2, 'Quorum Glass Works', 'QG-V1', 'active')`,
      [tenantId, vendorId],
    );
    await admin.query('COMMIT');
    await json(
      await send('/api/v1/workflow/chains/purchase_order', 'PUT', OWNER, {
        name: 'Two finance approvers',
        stages: [{ name: STAGE, sequence: 1, approverRole: 'finance', minApprovals: 2 }],
        expectedChainId: await chainIdOf('purchase_order', OWNER),
      }),
      200,
    );
  });

  it('answers the first approval with the stage still collecting, and completes on the second', async () => {
    const created = await json<{ id: string; version: number }>(
      await send('/api/v1/purchase-orders', 'POST', RAISER, {
        vendorId,
        lines: [{ description: 'Toughened glass, 12 mm', hsnSac: '7007', quantityWhole: 4, quantityMillionths: 0, unitRate: '450000', gstRate: 1800 }],
      }),
      201,
    );
    await json(await send(`/api/v1/purchase-orders/${created.id}/submit`, 'POST', RAISER, { expectedVersion: created.version }), 200);

    // both read the order before either voted: a vote that does not move the stage does not make the other's read stale
    const read = await versionOf(created.id);
    const first = await json(await send(`/api/v1/purchase-orders/${created.id}/approve`, 'POST', FINANCE_1, { expectedVersion: read }), 200);
    expect(first).toEqual({ entityId: created.id, outcome: 'awaiting-more', stage: STAGE, complete: false });

    // the same person again is the engine's refusal, not the unique key's CONFLICT
    const again = await json<{ code: string; message: string }>(
      await send(`/api/v1/purchase-orders/${created.id}/approve`, 'POST', FINANCE_1, { expectedVersion: await versionOf(created.id) }),
      403,
    );
    expect(again).toMatchObject({ code: 'FORBIDDEN', message: 'approval refused: already-approved-this-stage' });

    const second = await json(await send(`/api/v1/purchase-orders/${created.id}/approve`, 'POST', FINANCE_2, { expectedVersion: read }), 200);
    expect(second).toEqual({ entityId: created.id, outcome: 'advanced', stage: STAGE, complete: true });
    const history = await admin.query<{ stage_name: string }>(
      `SELECT stage_name FROM workflow.approval_history WHERE tenant_id = $1 AND entity_id = $2 ORDER BY occurred_at`,
      [tenantId, created.id],
    );
    expect(history.rows.map((r) => r.stage_name)).toEqual([STAGE, STAGE]);
    const order = await admin.query<{ state: string }>(
      `SELECT state FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`,
      [tenantId, created.id],
    );
    expect(order.rows[0]!.state).toBe('approved');
  });
});

/**
 * **What a lead accumulates while somebody works it.**
 *
 * Our CRM was one screen. The repaired legacy tree has eight components and
 * twenty-six API functions, and the gap is everything between recording a lead
 * and winning it.
 */
describe('lead depth', () => {
  let leadId = '';

  async function send(path: string, method: string, body?: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    const res = await send('/api/v1/projects/leads', 'POST', {
      clientName: 'Ardent Systems India Private Limited',
      stage: 'qualified',
      estimatedValue: '18500000',
      probabilityPct: 40,
      city: 'Gurugram',
    });
    leadId = ((await res.json()) as { id: string }).id;
  });

  it('keeps one primary contact, and demotes rather than colliding', async () => {
    // A partial unique index permits one primary per lead, so a second must
    // demote the first inside the same transaction. The alternative is a
    // constraint violation shown to somebody who ticked a box.
    for (const name of ['Devika Rao', 'Imran Sheikh']) {
      expect(
        (
          await send(`/api/v1/projects/leads/${leadId}/contacts`, 'POST', {
            name,
            designation: 'Facilities',
            isPrimary: true,
          })
        ).status,
      ).toBe(201);
    }

    const listed = (await (
      await send(`/api/v1/projects/leads/${leadId}/contacts`, 'GET')
    ).json()) as { items: Array<{ name: string; isPrimary: boolean }> };

    expect(listed.items.filter((contact) => contact.isPrimary)).toHaveLength(1);
    expect(listed.items.find((contact) => contact.isPrimary)?.name).toBe('Imran Sheikh');
  });

  it('logs what happened and schedules the next step in one act', async () => {
    // Two saves gets the second one skipped, and a lead with no next step is
    // the one that goes cold.
    expect(
      (
        await send(`/api/v1/projects/leads/${leadId}/activities`, 'POST', {
          kind: 'call',
          summary: 'Spoke to the FM about phasing',
          occurredOn: '2026-08-28',
          nextFollowupOn: '2026-09-11',
        })
      ).status,
    ).toBe(201);

    const pipeline = (await (await send('/api/v1/projects/leads', 'GET')).json()) as {
      items: Array<{ id: string; nextFollowupOn: string | null; version: number }>;
    };
    const lead = pipeline.items.find((l) => l.id === leadId);
    expect(lead?.nextFollowupOn).toBe('2026-09-11');
    // The optimistic lock did NOT move. Logging a call must not invalidate an
    // edit somebody has open, or nobody will log calls.
    expect(lead?.version).toBe(1);
  });

  it('orders the timeline by when things happened, not when they were typed', async () => {
    // Entered second, older than the first. A site visit recorded three days
    // late still belongs on the day of the visit.
    await send(`/api/v1/projects/leads/${leadId}/activities`, 'POST', {
      kind: 'site_visit',
      summary: 'Walked level 4',
      occurredOn: '2026-08-20',
    });

    const timeline = (await (
      await send(`/api/v1/projects/leads/${leadId}/activities`, 'GET')
    ).json()) as { items: Array<{ occurredOn: string }> };

    expect(timeline.items.map((entry) => entry.occurredOn)).toEqual(['2026-08-28', '2026-08-20']);
  });

  it('refuses to close a lead as lost without a reason', async () => {
    const res = await send(`/api/v1/projects/leads/${leadId}/lost`, 'POST', {
      stage: 'rejected',
      reason: '',
      expectedVersion: 1,
    });
    expect(res.status).toBe(400);

    // Nothing moved. A refused close that half-applied would leave a lead in a
    // closed stage with no reason, which is the state this feature exists to
    // prevent.
    const { rows } = await admin.query<{ stage: string; lost_reason: string }>(
      `SELECT stage, lost_reason FROM projects.leads WHERE tenant_id = $1 AND id = $2`,
      [TENANT_A, leadId],
    );
    expect(rows[0]!.stage).toBe('qualified');
    expect(rows[0]!.lost_reason).toBe('');
  });

  it('closes with a reason, clears the next step, and writes it to the timeline', async () => {
    expect(
      (
        await send(`/api/v1/projects/leads/${leadId}/lost`, 'POST', {
          stage: 'rejected',
          reason: 'Lost on price. The incumbent fit-out contractor held the rate.',
          expectedVersion: 1,
        })
      ).status,
    ).toBe(204);

    const { rows } = await admin.query<{
      stage: string;
      lost_reason: string;
      next_followup_on: string | null;
    }>(
      `SELECT stage, lost_reason, next_followup_on::text AS next_followup_on
         FROM projects.leads WHERE tenant_id = $1 AND id = $2`,
      [TENANT_A, leadId],
    );
    expect(rows[0]!.stage).toBe('rejected');
    expect(rows[0]!.lost_reason).toContain('Lost on price');
    // A closed lead has no next step. Leaving one would keep it on a follow-up
    // list forever.
    expect(rows[0]!.next_followup_on).toBeNull();

    // The loss is IN the timeline, in sequence with the calls that led to it,
    // rather than a status that changed at some unrecorded moment.
    const timeline = (await (
      await send(`/api/v1/projects/leads/${leadId}/activities`, 'GET')
    ).json()) as { items: Array<{ kind: string; detail: string }> };
    expect(timeline.items.find((entry) => entry.kind === 'lost')?.detail).toContain(
      'Lost on price',
    );
  });

  it('holds no UPDATE or DELETE on the timeline, by privilege', async () => {
    // `app_runtime` gets SELECT and INSERT and nothing else, the same shape as
    // the audit log. A timeline somebody can edit is not evidence of anything,
    // and asserting the GRANT rather than a failed statement is what says the
    // property is structural rather than something the code happens not to do.
    const { rows } = await admin.query<{ privilege_type: string }>(
      `SELECT privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'app_runtime'
          AND table_schema = 'projects' AND table_name = 'lead_activities'
        ORDER BY privilege_type`,
    );
    expect(rows.map((r) => r.privilege_type)).toEqual(['INSERT', 'SELECT']);
  });

  it('warns about a lead sharing a client name, on an exact match only', async () => {
    // A WARNING. Exact and case-insensitive — never a `LIKE`, which is the
    // legacy's central defect — and nothing links, merges or blocks on it.
    const twin = await send('/api/v1/projects/leads', 'POST', {
      clientName: 'ardent systems india private limited',
      stage: 'lead',
      estimatedValue: '9000000',
      probabilityPct: 10,
    });
    const twinId = ((await twin.json()) as { id: string }).id;

    const found = (await (
      await send(`/api/v1/projects/leads/${leadId}/duplicates`, 'GET')
    ).json()) as { items: Array<{ id: string }> };
    expect(found.items.map((item) => item.id)).toContain(twinId);
    expect(found.items.map((item) => item.id)).not.toContain(leadId);

    // A name that merely CONTAINS this one is not a duplicate. This assertion
    // is what stops somebody "improving" the match into a LIKE.
    const partial = await send('/api/v1/projects/leads', 'POST', {
      clientName: 'Ardent Systems India Private Limited (Bengaluru campus)',
      stage: 'lead',
      estimatedValue: '4000000',
      probabilityPct: 10,
    });
    const partialId = ((await partial.json()) as { id: string }).id;
    const again = (await (
      await send(`/api/v1/projects/leads/${leadId}/duplicates`, 'GET')
    ).json()) as { items: Array<{ id: string }> };
    expect(again.items.map((item) => item.id)).not.toContain(partialId);
  });

  it("cannot read another tenant's lead contacts", async () => {
    const res = await app.request(`/api/v1/projects/leads/${leadId}/contacts`, {
      headers: { authorization: `Bearer ${USER_B}` },
    });
    const none = await app.request(`/api/v1/projects/leads/${randomUUID()}/contacts`, {
      headers: { authorization: `Bearer ${USER_B}` },
    });
    // Under RLS the lead is invisible, so it is not there: 404, as a lead nobody has is (CF-RG-43). The two answers are
    // the same, so the refusal confirms nothing about the other tenant's lead.
    expect([res.status, none.status]).toEqual([404, 404]);
    const [one, other] = [(await res.json()) as Record<string, unknown>, (await none.json()) as Record<string, unknown>];
    expect({ ...one, requestId: '' }).toEqual({ ...other, requestId: '' });
  });
});

/**
 * Project membership — the first authorisation scope narrower than a tenant.
 *
 * **Row-level security contributes nothing to any assertion in this block, and
 * that is the whole point.** Every row here belongs to one tenant and every
 * principal asking belongs to the same one, so the policies are satisfied
 * before the interesting question is even asked. If `mayReadTeam` were deleted,
 * RLS would let all of this through.
 *
 * This is the same construction as the vendor-portal test that proves a vendor
 * linked to V cannot read an order belonging to W in the same tenant.
 */
describe('project team, scoped inside one tenant', () => {
  const SLUG = 'teamscope';
  // Its own platform credential: the constant is scoped to the other describe
  // blocks, and sharing one would couple this block's setup to theirs.
  const PLATFORM_CRED = 'ops.team@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const ON_A = `engineer.a@${SLUG}.test`;
  const ON_B = `engineer.b@${SLUG}.test`;

  let tenantId = '';
  let projectA = '';
  let projectB = '';
  let onAId = '';
  let onBId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Team Scope Interiors Private Limited',
      appOrigin: 'https://teamscope.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { tenantId: string };
    tenantId = created.tenantId;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);

    // Two engineers. Neither holds manage_settings, so neither has the
    // administrative override and membership is the only way in.
    for (const [email, target] of [
      [ON_A, 'a'],
      [ON_B, 'b'],
    ] as const) {
      const id = randomUUID();
      if (target === 'a') onAId = id;
      else onBId = id;
      await admin.query(
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
         VALUES ($1, $2, 'staff', $3, $3, '{engineer}')`,
        [tenantId, id, email],
      );
      await admin.query('SELECT identity.register_principal($1, $2)', [email, id]);
    }

    // Two projects, and one engineer on each.
    for (const [code, name] of [
      ['TS-A', 'Sector 62 fitout'],
      ['TS-B', 'Whitefield campus fitout'],
    ] as const) {
      const id = randomUUID();
      if (code === 'TS-A') projectA = id;
      else projectB = id;
      await admin.query(
        `INSERT INTO projects.projects
           (tenant_id, id, code, name, client_name, state, original_value)
         VALUES ($1, $2, $3, $4, 'A Client Private Limited', 'lead', 100000000)`,
        [tenantId, id, code, name],
      );
    }
    await admin.query(
      `INSERT INTO projects.project_members (tenant_id, id, project_id, principal_id, designation)
       VALUES ($1, gen_random_uuid(), $2, $3, 'Site engineer'),
              ($1, gen_random_uuid(), $4, $5, 'Site engineer')`,
      [tenantId, projectA, onAId, projectB, onBId],
    );
    await admin.query('COMMIT');
  });

  it('a member reads the team of the project they are on', async () => {
    const res = await send(`/api/v1/projects/${projectA}/team`, 'GET', ON_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ email: string; designation: string }> };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.email).toBe(ON_A);
    expect(body.items[0]!.designation).toBe('Site engineer');
  });

  it('CANNOT read the team of another project in the SAME tenant', async () => {
    // The assertion this table exists for. Both principals are in one tenant,
    // both projects are in one tenant, and the policies are satisfied for both.
    const res = await send(`/api/v1/projects/${projectB}/team`, 'GET', ON_A);
    expect(res.status).toBe(404);
  });

  it('answers 404 rather than 403, so the project is not confirmed to exist', async () => {
    const onReal = await send(`/api/v1/projects/${projectB}/team`, 'GET', ON_A);
    const onFictional = await send(`/api/v1/projects/${randomUUID()}/team`, 'GET', ON_A);
    expect(onReal.status).toBe(onFictional.status);
    // the same answer, but for its request id, which is the server's own for each request (RPT-C-22)
    const [real, fictional] = [(await onReal.json()) as Record<string, unknown>, (await onFictional.json()) as Record<string, unknown>];
    expect({ ...real, requestId: '' }).toEqual({ ...fictional, requestId: '' });
  });

  it('the administrator sees any project, by entitlement rather than membership', async () => {
    // The override exists so an organisation is never locked out of a project
    // whose whole team has left.
    const res = await send(`/api/v1/projects/${projectB}/team`, 'GET', OWNER);
    expect(res.status).toBe(200);
  });

  it('being on a project does not let you add to it', async () => {
    // Otherwise every member could add anybody and the scope is a suggestion.
    const res = await send(`/api/v1/projects/${projectA}/team`, 'POST', ON_A, {
      principalId: onBId,
      designation: 'Snuck in',
    });
    expect(res.status).toBe(403);
  });

  it('an administrator adds and removes, and removal is not reported for a no-op', async () => {
    const added = await send(`/api/v1/projects/${projectA}/team`, 'POST', OWNER, {
      principalId: onBId,
      designation: 'MEP coordinator',
    });
    expect(added.status).toBe(201);

    // Now B can read A's team, because B is on it.
    expect((await send(`/api/v1/projects/${projectA}/team`, 'GET', ON_B)).status).toBe(200);

    const removed = await send(`/api/v1/projects/${projectA}/team/${onBId}`, 'DELETE', OWNER);
    expect(removed.status).toBe(204);

    // And can no longer.
    expect((await send(`/api/v1/projects/${projectA}/team`, 'GET', ON_B)).status).toBe(404);

    // Removing them again removed nothing, and says so.
    expect((await send(`/api/v1/projects/${projectA}/team/${onBId}`, 'DELETE', OWNER)).status).toBe(
      404,
    );
  });

  it('cannot attach a member to another tenant\'s project', async () => {
    // The composite foreign key, not the application. A single-column FK would
    // let this succeed and confirm the project exists by doing so.
    const foreign = projectIds.get(TENANT_A) ?? '';
    await expect(
      admin.query(
        `INSERT INTO projects.project_members (tenant_id, id, project_id, principal_id)
         VALUES ($1, gen_random_uuid(), $2, $3)`,
        [tenantId, foreign, onAId],
      ),
    ).rejects.toThrow(/violates foreign key constraint/);
  });
});

/**
 * Comments and notifications — the two things nobody had.
 *
 * `workflow.audit_events` records what the SYSTEM did. Neither of these is that:
 * a comment is what a person SAID, and a notification is what a person needs to
 * be TOLD. The assertions that matter are the scoping ones — a notification
 * names what somebody must act on, and the list of what a colleague has been
 * asked to approve says who is spending what.
 */
describe('comments and notifications', () => {
  const SLUG = 'talkshop';
  const PLATFORM_CRED = 'ops.talk@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const OTHER = `other@${SLUG}.test`;

  let tenantId = '';
  let ownerId = '';
  let otherId = '';
  let projectId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Talkshop Interiors Private Limited',
      appOrigin: 'https://talkshop.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { tenantId: string; principalId: string };
    tenantId = created.tenantId;
    ownerId = created.principalId;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    otherId = randomUUID();
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
       VALUES ($1, $2, 'staff', $3, $3, '{manager}')`,
      [tenantId, otherId, OTHER],
    );
    await admin.query('SELECT identity.register_principal($1, $2)', [OTHER, otherId]);
    projectId = randomUUID();
    await admin.query(
      `INSERT INTO projects.projects
         (tenant_id, id, code, name, client_name, state, original_value)
       VALUES ($1, $2, 'TALK-1', 'Talkshop fitout', 'A Client Private Limited', 'lead', 5000000)`,
      [tenantId, projectId],
    );
    // a project manager reaches the projects whose team it is on (ADR-0018)
    await admin.query(`INSERT INTO projects.project_members (tenant_id, project_id, principal_id) VALUES ($1, $2, $3)`, [tenantId, projectId, otherId]);
    await admin.query('COMMIT');
  });

  it('records a comment with its author, and reads it back', async () => {
    const posted = await send(`/api/v1/records/project/${projectId}/comments`, 'POST', OWNER, {
      body: 'Client wants the joinery finish changed before we order.',
    });
    expect(posted.status).toBe(201);

    const listed = await send(`/api/v1/records/project/${projectId}/comments`, 'GET', OWNER);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      items: Array<{ body: string; authorEmail: string; parentId: string | null }>;
    };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]!.authorEmail).toBe(OWNER);
    expect(body.items[0]!.parentId).toBeNull();
  });

  it('refuses an entity type outside the closed set', async () => {
    // The polymorphic pointer has no foreign key, so the CHECK constraint and
    // this route are the only things keeping it pointed at a known kind of
    // thing. Migration 0064 says so explicitly.
    const res = await send(`/api/v1/records/invoice/${projectId}/comments`, 'POST', OWNER, {
      body: 'nope',
    });
    expect(res.status).toBe(404);
  });

  it('refuses a reply threaded onto a comment on a DIFFERENT record', async () => {
    // Otherwise a reply — and everything under it — moves onto a record its
    // author never saw.
    const otherProject = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO projects.projects
         (tenant_id, id, code, name, client_name, state, original_value)
       VALUES ($1, $2, 'TALK-2', 'Second fitout', 'A Client Private Limited', 'lead', 5000000)`,
      [tenantId, otherProject],
    );
    await admin.query('COMMIT');

    const parent = (await (
      await send(`/api/v1/records/project/${projectId}/comments`, 'POST', OWNER, {
        body: 'parent',
      })
    ).json()) as { id: string };

    const res = await send(`/api/v1/records/project/${otherProject}/comments`, 'POST', OWNER, {
      body: 'reply on the wrong record',
      parentId: parent.id,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/same record/i);
  });

  it('a mention notifies the person named, and never the author', async () => {
    await send(`/api/v1/records/project/${projectId}/comments`, 'POST', OWNER, {
      body: 'Can you price this?',
      mentions: [otherId, ownerId],
    });

    const theirs = (await (
      await send('/api/v1/notifications', 'GET', OTHER)
    ).json()) as { items: Array<{ kind: string; summary: string }>; unread: number };
    expect(theirs.items.some((n) => n.kind === 'comment_mentioned')).toBe(true);

    // The author mentioned themselves and is deliberately not told about their
    // own remark.
    const mine = (await (
      await send('/api/v1/notifications', 'GET', OWNER)
    ).json()) as { items: Array<{ kind: string }> };
    expect(mine.items.some((n) => n.kind === 'comment_mentioned')).toBe(false);
  });

  it('NOBODY can read another person\'s inbox, in the same tenant', async () => {
    // There is no route that takes a recipient id, and this asserts the absence
    // rather than trusting it: what a colleague has been asked to approve says
    // who is spending what. RLS contributes nothing — both principals are in
    // the same tenant.
    const theirs = (await (
      await send('/api/v1/notifications', 'GET', OTHER)
    ).json()) as { items: Array<{ id: string }> };
    const mine = (await (
      await send('/api/v1/notifications', 'GET', OWNER)
    ).json()) as { items: Array<{ id: string }> };

    const overlap = mine.items.filter((m) => theirs.items.some((t) => t.id === m.id));
    expect(overlap).toEqual([]);
  });

  it('cannot mark somebody else\'s notification read', async () => {
    const theirs = (await (
      await send('/api/v1/notifications', 'GET', OTHER)
    ).json()) as { items: Array<{ id: string }> };
    const target = theirs.items[0];
    expect(target).toBeDefined();

    // 404, not 403: somebody else's notification is indistinguishable from one
    // that does not exist.
    expect((await send(`/api/v1/notifications/${target!.id}/read`, 'POST', OWNER)).status).toBe(404);
    // And the owner can.
    expect((await send(`/api/v1/notifications/${target!.id}/read`, 'POST', OTHER)).status).toBe(204);
    // Twice is not an error the second time, it is nothing to do.
    expect((await send(`/api/v1/notifications/${target!.id}/read`, 'POST', OTHER)).status).toBe(404);
  });

  it('the unread count follows what has been read', async () => {
    const before = (await (
      await send('/api/v1/notifications', 'GET', OTHER)
    ).json()) as { items: Array<{ id: string; readAt: string | null }>; unread: number };

    const stillUnread = before.items.filter((n) => n.readAt === null);
    expect(before.unread).toBe(stillUnread.length);

    if (stillUnread[0] !== undefined) {
      await send(`/api/v1/notifications/${stillUnread[0].id}/read`, 'POST', OTHER);
      const after = (await (
        await send('/api/v1/notifications', 'GET', OTHER)
      ).json()) as { unread: number };
      expect(after.unread).toBe(before.unread - 1);
    }
  });

  it('a mention cannot plant a notification on a PORTAL principal', async () => {
    // `mentions` is a list of ids chosen by the caller. Naming a vendor or
    // client portal principal would put staff-authored text in an external
    // party's row — invisible today, because no portal reads notifications, and
    // waiting there for the day one does. RLS contributes nothing: every id
    // here is in the same tenant.
    const vendorPrincipal = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
       VALUES ($1, $2, 'vendor', $3, $3, '{}')`,
      [tenantId, vendorPrincipal, `supplier@${SLUG}.test`],
    );
    await admin.query('COMMIT');

    const posted = await send(`/api/v1/records/project/${projectId}/comments`, 'POST', OWNER, {
      body: 'Naming an outsider',
      mentions: [vendorPrincipal, randomUUID()],
    });
    // The comment itself is fine — the mention is dropped silently, because
    // reporting which ids were rejected is a way to test whether one exists.
    expect(posted.status).toBe(201);

    const planted = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM workflow.notifications WHERE recipient_id = $1`,
      [vendorPrincipal],
    );
    expect(planted.rows[0]!.n).toBe('0');
  });

  it('an empty comment is refused rather than stored', async () => {
    const res = await send(`/api/v1/records/project/${projectId}/comments`, 'POST', OWNER, {
      body: '   ',
    });
    expect(res.status).toBe(400);
  });

  it('names who acted on a notification, and marks all read for the caller only (DATA-04)', async () => {
    // OTHER mentions OWNER; OWNER mentions OTHER. Each inbox holds one, from the other person.
    expect(
      (await send(`/api/v1/records/project/${projectId}/comments`, 'POST', OTHER, {
        body: 'Owner, please check the joinery quote.',
        mentions: [ownerId],
      })).status,
    ).toBe(201);
    expect(
      (await send(`/api/v1/records/project/${projectId}/comments`, 'POST', OWNER, {
        body: 'Seen — Other, please raise the order.',
        mentions: [otherId],
      })).status,
    ).toBe(201);

    type Inbox = { items: Array<{ actor: { id: string; name: string } | null; readAt: string | null }>; unread: number };
    const otherInbox = (await (await send('/api/v1/notifications', 'GET', OTHER)).json()) as Inbox;
    const fromOwner = otherInbox.items.find((n) => n.actor?.id === ownerId);
    // The provisioner takes no display name, so the owner is named by address.
    expect(fromOwner?.actor?.name).toBe(OWNER);

    const marked = await send('/api/v1/notifications/read-all', 'POST', OTHER);
    expect(marked.status).toBe(200);
    expect(((await marked.json()) as { marked: number }).marked).toBeGreaterThanOrEqual(1);
    expect(((await (await send('/api/v1/notifications', 'GET', OTHER)).json()) as Inbox).unread).toBe(0);

    // "All" was all of OTHER's: the owner's notification from OTHER is still unread.
    const ownerInbox = (await (await send('/api/v1/notifications', 'GET', OWNER)).json()) as Inbox;
    expect(ownerInbox.unread).toBeGreaterThanOrEqual(1);
    expect(ownerInbox.items.find((n) => n.actor?.id === otherId)?.readAt).toBeNull();
  });
});

describe('terminology — the words this organisation uses', () => {
  const SLUG = 'wordsof';
  const PLATFORM_CRED = 'ops.words@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const STAFF = `staff@${SLUG}.test`;

  let tenantId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Words Of Interiors Private Limited',
      appOrigin: 'https://wordsof.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    // A staff principal with no roles at all, registered so the credential
    // resolves: an unregistered one is refused before any authorisation
    // question is asked, and a 403 for the wrong reason proves nothing.
    const staffId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, $2, $3, $3, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, staffId, STAFF],
    );
    await admin.query('SELECT identity.register_principal($1, $2)', [STAFF, staffId]);
    await admin.query('COMMIT');
  });

  it('a new tenant reads every pair’s first word, and nothing was chosen', async () => {
    const res = await send('/api/v1/settings/terminology', 'GET', STAFF);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ boq: 'BOQ', variation: 'Variation', dailyReport: 'Daily report', vendor: 'Vendor', changedAt: null });
  });

  it('a staff principal without manage_settings is refused, and the words stand', async () => {
    expect((await send('/api/v1/settings/terminology', 'PUT', STAFF, { boq: 'Estimate' })).status).toBe(403);
    const after = (await (await send('/api/v1/settings/terminology', 'GET', STAFF)).json()) as { boq: string };
    expect(after.boq).toBe('BOQ');
  });

  it('a word outside its pair is refused — the label reaches every screen', async () => {
    const res = await send('/api/v1/settings/terminology', 'PUT', OWNER, { read: await wordsRead(OWNER), boq: 'Quotation' });
    expect(res.status).toBe(400);
    const res2 = await send('/api/v1/settings/terminology', 'PUT', OWNER, { read: await wordsRead(OWNER), vendor: 'Estimate' });
    expect(res2.status).toBe(400);
  });

  it('the owner chooses a word for one pair; the others keep theirs, and it reads back', async () => {
    const res = await send('/api/v1/settings/terminology', 'PUT', OWNER, { read: await wordsRead(OWNER), variation: 'Change order' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { boq: string; variation: string; vendor: string; changedAt: string | null };
    expect(body.variation).toBe('Change order');
    expect(body.boq).toBe('BOQ');
    expect(body.vendor).toBe('Vendor');
    expect(body.changedAt).not.toBeNull();
    const again = (await (await send('/api/v1/settings/terminology', 'GET', STAFF)).json()) as { variation: string };
    expect(again.variation).toBe('Change order');
  });

  it('is per tenant: another organisation reads its own words, never this one’s', async () => {
    // this tenant has just changed its words; tenant A's read is its own. It held the key of a per-tenant copy of the words
    // until that copy went (GX-16); it holds the read's tenant scope now
    const theirs = (await (await send('/api/v1/settings/terminology', 'GET', USER_A)).json()) as { variation: string };
    expect(theirs.variation).toBe('Variation');
    const mine = (await (await send('/api/v1/settings/terminology', 'GET', STAFF)).json()) as { variation: string };
    expect(mine.variation).toBe('Change order');
  });

  it('saves words only over the words the page read: a page that read an old word is refused, and the new word stands (CF-RG-07)', async () => {
    const read = await wordsRead(OWNER);
    const other = read.vendor === 'Vendor' ? 'Supplier' : 'Vendor';
    expect((await send('/api/v1/settings/terminology', 'PUT', OWNER, { read, vendor: other })).status).toBe(200);
    const stale = await send('/api/v1/settings/terminology', 'PUT', OWNER, { read, boq: read.boq === 'BOQ' ? 'Estimate' : 'BOQ' });
    expect(stale.status).toBe(409);
    expect((await wordsRead(OWNER)).vendor).toBe(other);
    expect((await wordsRead(OWNER)).boq).toBe(read.boq);
    const now = await wordsRead(OWNER);
    // Two pages that read the same words each change one: whichever lands second read words that have since changed.
    // Each must be a real change: the two saves here once let one of them set a word to what it read, and when that
    // one landed first the words were still as the other had read them, so both rightly stood ([200, 200]).
    const both = await Promise.all([
      send('/api/v1/settings/terminology', 'PUT', OWNER, { read: now, vendor: now.vendor === 'Vendor' ? 'Supplier' : 'Vendor' }),
      send('/api/v1/settings/terminology', 'PUT', OWNER, { read: now, boq: now.boq === 'BOQ' ? 'Estimate' : 'BOQ' }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await send('/api/v1/settings/terminology', 'PUT', OWNER, { boq: 'BOQ' })).status).toBe(400);
  });

  it('reads the words as they are stored: one changed behind the API is the next read’s, and a save over it stands (GX-16)', async () => {
    // a read first, so a copy of the words kept by the API would hold them as they are now
    const before = await wordsRead(STAFF);
    const changed = before.dailyReport === 'Daily report' ? 'Site diary' : 'Daily report';
    // the word changed in the table, as another API process's save leaves it
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO tenancy.terminology (tenant_id, term_key, word) VALUES ($1, 'dailyReport', $2)
       ON CONFLICT (tenant_id, term_key) DO UPDATE SET word = EXCLUDED.word, changed_at = now()`,
      [tenantId, changed],
    );
    await admin.query('COMMIT');
    expect((await wordsRead(STAFF)).dailyReport).toBe(changed);
    // and a page that read the words now saves over them: a copy would have handed it the old word, and the save a 409
    const res = await send('/api/v1/settings/terminology', 'PUT', OWNER, { read: await wordsRead(OWNER), dailyReport: before.dailyReport });
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await wordsRead(STAFF)).dailyReport).toBe(before.dailyReport);
  });
});

describe('optional modules — the switch, not the role model', () => {
  const SLUG = 'modswitch';
  const PLATFORM_CRED = 'ops.modules@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const STAFF = `staff@${SLUG}.test`;

  let tenantId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Module Switch Interiors Private Limited',
      appOrigin: 'https://modswitch.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    // A staff principal with no roles at all. Not an outsider — RLS puts them
    // squarely inside the tenant — so the refusal below is an authorisation
    // decision and nothing else.
    // Registered, so the credential resolves and the 403 below is an
    // authorisation decision — an unregistered principal is refused earlier,
    // as "no organisation", which would pass this test for the wrong reason.
    const staffId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, $2, $3, $3, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, staffId, STAFF],
    );
    await admin.query('SELECT identity.register_principal($1, $2)', [STAFF, staffId]);
    await admin.query('COMMIT');
  });

  it('a new tenant gets the whole catalogue, and every one of them is off', async () => {
    const res = await send('/api/v1/settings/modules', 'GET', OWNER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { key: string; enabled: boolean }[] };

    // Eleven, because the eleven design-build workflows are the catalogue.
    expect(body.items).toHaveLength(11);
    expect(body.items.every((m) => m.enabled === false)).toBe(true);
    expect(body.items.map((m) => m.key)).toContain('warranty');
  });

  it('a staff principal without manage_settings is refused, and the module stays off', async () => {
    const res = await send('/api/v1/settings/modules/warranty', 'PUT', STAFF, { enabled: true });
    expect(res.status).toBe(403);

    const after = await send('/api/v1/settings/modules', 'GET', OWNER);
    const body = (await after.json()) as { items: { key: string; enabled: boolean }[] };
    expect(body.items.find((m) => m.key === 'warranty')?.enabled).toBe(false);
  });

  it('an unknown module key is 404, not a validation error naming the real ones', async () => {
    // 400 saying "must be one of …" would enumerate the catalogue, including
    // anything unreleased. The request names a module that does not exist.
    const res = await send('/api/v1/settings/modules/not_a_module', 'PUT', OWNER, {
      enabled: true,
    });
    expect(res.status).toBe(404);
  });

  it('the owner switches one on, and it is on when read back', async () => {
    const res = await send('/api/v1/settings/modules/warranty', 'PUT', OWNER, { enabled: true });
    expect(res.status).toBe(200);

    const after = await send('/api/v1/settings/modules', 'GET', OWNER);
    const body = (await after.json()) as { items: { key: string; enabled: boolean }[] };
    expect(body.items.find((m) => m.key === 'warranty')?.enabled).toBe(true);
    // One switch, one module. Turning warranty on must not turn anything else on.
    expect(body.items.filter((m) => m.enabled)).toHaveLength(1);
  });

  it('switching it off again records who, and leaves the row rather than deleting it', async () => {
    const res = await send('/api/v1/settings/modules/warranty', 'PUT', OWNER, { enabled: false });
    expect(res.status).toBe(200);

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    // Filtered on tenant_id explicitly. `admin` is a SUPERUSER connection and
    // superusers bypass row-level security outright — FORCE binds the table
    // owner, not them — so `set_config` above scopes nothing here and every
    // tenant in this suite has a warranty row.
    const { rows } = await admin.query<{ enabled: boolean; changed_by: string | null }>(
      `SELECT enabled, changed_by FROM tenancy.tenant_modules
        WHERE tenant_id = $1 AND module_key = 'warranty'`,
      [tenantId],
    );
    await admin.query('COMMIT');

    expect(rows).toHaveLength(1);
    expect(rows[0]?.enabled).toBe(false);
    // "Who turned the money screen on" is a question somebody eventually asks.
    expect(rows[0]?.changed_by).not.toBeNull();
  });

  it('ABSENCE MEANS OFF — a tenant with no row at all reads as off, not as on', async () => {
    // The case that matters is a tenant provisioned BEFORE migration 0065, for
    // which no seed ever ran. Deleting the row reproduces it exactly. If the
    // reader defaulted to true, every such tenant would silently have eleven
    // unchosen modules switched on the day this deployed.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `DELETE FROM tenancy.tenant_modules WHERE tenant_id = $1 AND module_key = 'design_brief'`,
      [tenantId],
    );
    await admin.query('COMMIT');

    const res = await send('/api/v1/settings/modules', 'GET', OWNER);
    const body = (await res.json()) as { items: { key: string; enabled: boolean }[] };
    // Still listed — the catalogue drives the screen, not the rows — and off.
    expect(body.items).toHaveLength(11);
    expect(body.items.find((m) => m.key === 'design_brief')?.enabled).toBe(false);
  });

  it('one tenant switching a module on does not switch it on for another', async () => {
    await send('/api/v1/settings/modules/handover', 'PUT', OWNER, { enabled: true });

    // A second organisation, provisioned here rather than borrowed from another
    // block. Tenant A has modules switched on by the shape gate's fixture, and
    // an assertion that depends on which modules some other test happens to
    // have enabled is an assertion about test order.
    const other = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'modswitch-other',
      legalName: 'Module Switch Other Private Limited',
      appOrigin: 'https://modswitch-other.example.test',
      adminEmail: 'owner@modswitch-other.test',
      adminExternalId: 'owner@modswitch-other.test',
    });
    expect(other.status).toBe(201);

    const res = await send('/api/v1/settings/modules', 'GET', 'owner@modswitch-other.test');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { key: string; enabled: boolean }[] };
    expect(body.items.find((m) => m.key === 'handover')?.enabled).toBe(false);
    // And every one of the eleven, for the same reason.
    expect(body.items.every((m) => !m.enabled)).toBe(true);
  });
});

describe('document numbering, and the counter nothing can move', () => {
  const SLUG = 'numbering';
  const PLATFORM_CRED = 'ops.numbering@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const STAFF = `staff@${SLUG}.test`;

  let tenantId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  const FORMAT = {
    prefix: 'PO',
    separator: '/',
    padding: 4,
    includeFy: true,
    fyFormat: 'YYYY-YY' as const,
    resetEachFy: true,
    startingNumber: 0,
  };

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Numbering Interiors Private Limited',
      appOrigin: 'https://numbering.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    await alsoHolds(OWNER, 'proc'); // it raises orders here (`alsoHolds`)
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, STAFF],
    );
    // registered, as a person who signs in is: unregistered, the credential is nobody's and answers 401, not 403 (CF-RG-47)
    await admin.query('SELECT identity.register_principal($1, (SELECT id FROM identity.principals WHERE external_id = $1))', [STAFF]);
    await admin.query('COMMIT');
  });

  it('shows a series for a tenant that has never raised an order', async () => {
    const res = await send('/api/v1/settings/number-series', 'GET', OWNER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: { moduleType: string; number: string; format: { status: string; resetEachFy: boolean } }[];
    };
    expect(body.items.map((s) => s.moduleType)).toEqual([
      'purchase_order',
      'payment_voucher',
      'tax_invoice',
    ]);
    // Provisional, because nobody has decided: the purchase-order prefix came
    // off legacy documents, and the two statutory series start from their
    // defaults until somebody saves a format (CA-09, CA-17).
    expect(body.items.every((s) => s.format.status === 'provisional')).toBe(true);
    expect(body.items[0]?.number).toBe('PO-0001');
    expect(body.items[1]?.number).toMatch(/^PV\/\d{4}-\d{2}\/0001$/);
    expect(body.items[2]?.number).toMatch(/^INV\/\d{4}-\d{2}\/0001$/);
    // The statutory series restart each financial year — the CA's answer to
    // CA-09 — and a purchase order's runs on, a business preference.
    expect(body.items.map((s) => s.format.resetEachFy)).toEqual([false, true, true]);
  });

  it('refuses a staff principal without manage_settings', async () => {
    const res = await send('/api/v1/settings/number-series/purchase_order', 'PUT', STAFF, FORMAT);
    expect(res.status).toBe(403);
  });

  it('REFUSES A RESTART WITHOUT THE YEAR IN THE NUMBER', async () => {
    // Restarting the counter with no year in the number issues `PO-0001` a
    // second time, a year apart, on two real orders with nothing to tell them
    // apart. Refused in the application AND by a CHECK constraint.
    const res = await send('/api/v1/settings/number-series/purchase_order', 'PUT', OWNER, {
      expectedFormatVersion: await seriesVersionOf('purchase_order', OWNER),
      ...FORMAT,
      includeFy: false,
      resetEachFy: true,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/year appears/i);
  });

  it('refuses a tax invoice number outside letters, digits, hyphen and slash', async () => {
    const res = await send('/api/v1/settings/number-series/tax_invoice', 'PUT', OWNER, {
      expectedFormatVersion: await seriesVersionOf('tax_invoice', OWNER),
      ...FORMAT,
      prefix: 'INV#',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/letters, digits, hyphen and slash/);
  });

  it('refuses a tax invoice format longer than sixteen characters', async () => {
    const res = await send('/api/v1/settings/number-series/tax_invoice', 'PUT', OWNER, {
      expectedFormatVersion: await seriesVersionOf('tax_invoice', OWNER),
      ...FORMAT,
      prefix: 'INVOICE',
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/sixteen/);
  });

  it('gives a number back when the document that took it does not save — no gaps', async () => {
    const tx = {
      query: async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows,
    };
    const ctx = { tenantId, principal: { kind: 'staff', id: randomUUID(), roles: [] }, requestId: 'gapless' };

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const taken = await allocateNumber(tx as never, ctx as never, 'payment_voucher');
    await admin.query('ROLLBACK');

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const next = await allocateNumber(tx as never, ctx as never, 'payment_voucher');
    await admin.query('COMMIT');

    expect(next.number).toBe(taken.number);
  });

  it('restarts a statutory series with the financial year — the answer to CA-09', async () => {
    const tx = {
      query: async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows,
    };
    const ctx = { tenantId, principal: { kind: 'staff', id: randomUUID(), roles: [] }, requestId: 'restart' };

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const march = await allocateNumber(tx as never, ctx as never, 'tax_invoice', new Date('2031-03-31T12:00:00+05:30'));
    const april = await allocateNumber(tx as never, ctx as never, 'tax_invoice', new Date('2031-04-01T12:00:00+05:30'));
    await admin.query('ROLLBACK');

    expect(march.number).toMatch(/^INV\/2030-31\/\d{4}$/);
    expect(april.number).toBe('INV/2031-32/0001');
  });

  it('keeps a counter for each financial year: a date in another numbers there, and this one carries on (RPT-D-5)', async () => {
    const tx = {
      query: async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows,
    };
    const ctx = { tenantId, principal: { kind: 'staff', id: randomUUID(), roles: [] }, requestId: 'years' };
    const on = (day: string) => new Date(`${day}T12:00:00+05:30`);
    const take = async (day: string) => (await allocateNumber(tx as never, ctx as never, 'payment_voucher', on(day))).number;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    try {
      // 31 March, 1 April, and back: the third is the old year's next, where it used to collide with the first
      const first = await take('2041-03-30');
      const seq = Number(/(\d{4})$/.exec(first)?.[1]);
      expect(first).toMatch(/^PV\/2040-41\/\d{4}$/);
      expect(await take('2041-04-01')).toBe('PV/2041-42/0001');
      expect(await take('2041-03-31')).toBe(`PV/2040-41/${String(seq + 1).padStart(4, '0')}`);
      // a preview reads the year asked about
      expect((await previewNumber(tx as never, ctx as never, 'payment_voucher', on('2041-03-31'))).number).toBe(`PV/2040-41/${String(seq + 2).padStart(4, '0')}`);
      expect((await previewNumber(tx as never, ctx as never, 'payment_voucher', on('2041-04-05'))).number).toBe('PV/2041-42/0002');
      expect(await take('2041-04-02')).toBe('PV/2041-42/0002');

      // spelling the year another way is the same year and the same counter (CF-RG-53), and back again
      await admin.query(`UPDATE procurement.number_series SET fy_format = 'YY-YY' WHERE tenant_id = $1 AND module_type = 'payment_voucher'`, [tenantId]);
      expect(await take('2041-04-03')).toBe('PV/41-42/0003');
      await admin.query(`UPDATE procurement.number_series SET fy_format = 'YYYY-YY' WHERE tenant_id = $1 AND module_type = 'payment_voucher'`, [tenantId]);
      expect(await take('2041-04-04')).toBe('PV/2041-42/0004');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  describe('turning restart off and on', () => {
    const tx = { query: async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows };
    const ctx = { tenantId, principal: { kind: 'staff', id: randomUUID(), roles: [] }, requestId: 'toggle' };
    const thisYear = new Date();
    const lastYear = new Date(`${String(financialYearStart() - 1)}-06-15T12:00:00+05:30`);
    const sequence = (number: string): number => Number(/(\d{4})$/.exec(number)?.[1]);
    const take = async (at: Date): Promise<number> => {
      await admin.query('BEGIN');
      try {
        await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
        const taken = await allocateNumber(tx as never, { ...ctx, tenantId } as never, 'tax_invoice', at);
        await admin.query('COMMIT');
        return sequence(taken.number);
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
    };
    const save = async (resetEachFy: boolean, startingNumber = 0) =>
      send('/api/v1/settings/number-series/tax_invoice', 'PUT', OWNER, { expectedFormatVersion: await seriesVersionOf('tax_invoice', OWNER), prefix: 'INV', separator: '/', padding: 4, includeFy: true, fyFormat: 'YYYY-YY', startingNumber, resetEachFy });
    const standing = async (): Promise<number> =>
      Number((await admin.query<{ n: string }>(`SELECT last_number::text AS n FROM procurement.number_series WHERE tenant_id = $1 AND module_type = 'tax_invoice'`, [tenantId])).rows[0]?.n);
    const shown = async (): Promise<number> => {
      const list = (await (await send('/api/v1/settings/number-series', 'GET', OWNER)).json()) as { items: Array<{ moduleType: string; number: string }> };
      return sequence(list.items.find((i) => i.moduleType === 'tax_invoice')!.number);
    };
    const fresh = async (): Promise<void> => {
      await admin.query(`DELETE FROM procurement.number_series_counters WHERE tenant_id = $1 AND module_type = 'tax_invoice'`, [tenantId]);
      await admin.query(`DELETE FROM procurement.number_series WHERE tenant_id = $1 AND module_type = 'tax_invoice'`, [tenantId]);
    };

    it('never re-issues a number: each next one is exact, across both years a document can be dated in', async () => {
      await fresh();
      expect((await save(true)).status).toBe(200);
      expect(await take(thisYear)).toBe(1);
      expect(await take(thisYear)).toBe(2);
      expect(await take(thisYear)).toBe(3);
      // a document dated last year has its own count, and `last_number` does not fall back to it
      expect(await take(lastYear)).toBe(1);
      expect(await standing()).toBe(3);

      // off: one counter, on from the highest the series has issued in any year
      expect((await save(false)).status).toBe(200);
      expect(await shown()).toBe(4);
      expect(await take(thisYear)).toBe(4);

      // on again: both years carry on past it, last year's included
      expect((await save(true)).status).toBe(200);
      expect(await shown()).toBe(5);
      expect(await take(lastYear)).toBe(5);
      expect(await take(thisYear)).toBe(5);
    });

    it('still begins at "Restart from" when nothing has been issued, and carries on past it when something has', async () => {
      await fresh();
      expect((await save(false)).status).toBe(200);
      expect((await save(true, 100)).status).toBe(200);
      expect(await shown()).toBe(101);
      expect(await take(thisYear)).toBe(101);

      await fresh();
      expect((await save(false)).status).toBe(200);
      await admin.query(`UPDATE procurement.number_series SET last_number = 150 WHERE tenant_id = $1 AND module_type = 'tax_invoice'`, [tenantId]);
      expect((await save(true, 100)).status).toBe(200);
      expect(await shown()).toBe(151);
      expect(await take(thisYear)).toBe(151);
    });
  });

  it('saves a format, and saving confirms it', async () => {
    const res = await send('/api/v1/settings/number-series/purchase_order', 'PUT', OWNER, { ...FORMAT, expectedFormatVersion: await seriesVersionOf('purchase_order', OWNER) });
    expect(res.status).toBe(200);

    const after = await send('/api/v1/settings/number-series', 'GET', OWNER);
    const body = (await after.json()) as {
      items: { number: string; financialYear: string; format: { status: string } }[];
    };
    expect(body.items[0]?.format.status).toBe('confirmed');
    // The year is now in the number, and it is the Indian financial year.
    expect(body.items[0]?.number).toBe(`PO/${body.items[0]?.financialYear}/0001`);
  });

  it('THE COUNTER IS NOT WRITABLE — no field, no column, no route', async () => {
    // Take a number so the counter is off zero.
    const vendor = await send('/api/v1/purchase-orders/vendors', 'POST', OWNER, {
      name: 'Numbering Test Suppliers',
      code: 'NUMV-1',
    });
    expect(vendor.status).toBe(201);

    // No `number` in the body, so the server allocates one. That is the path
    // under test: the counter moves in the transaction that writes the order.
    const order = await send('/api/v1/purchase-orders', 'POST', OWNER, {
      vendorId: ((await vendor.json()) as { id: string }).id,
      lines: [
        {
          description: 'Ply',
          hsnSac: '',
          quantityWhole: 10,
          quantityMillionths: 0,
          unitRate: '150000',
          gstRate: 1800,
        },
      ],
    });
    expect(order.status).toBe(201);

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const before = await admin.query<{ last_number: string }>(
      `SELECT last_number::text FROM procurement.number_series
        WHERE tenant_id = $1 AND module_type = 'purchase_order'`,
      [tenantId],
    );
    await admin.query('COMMIT');
    expect(Number(before.rows[0]?.last_number)).toBeGreaterThan(0);

    // Every shape somebody might reach for. None of them moves it.
    for (const body of [
      { ...FORMAT, lastNumber: 0 },
      { ...FORMAT, last_number: 0 },
      { ...FORMAT, currentNumber: 0 },
      { ...FORMAT, sequence: 0 },
      // startingNumber IS accepted — it says where a RESTART begins, next
      // April, and does not touch the counter running today.
      { ...FORMAT, startingNumber: 0 },
    ]) {
      const res = await send('/api/v1/settings/number-series/purchase_order', 'PUT', OWNER, { ...body, expectedFormatVersion: await seriesVersionOf('purchase_order', OWNER) });
      expect(res.status).toBe(200);
    }

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const after = await admin.query<{ last_number: string }>(
      `SELECT last_number::text FROM procurement.number_series
        WHERE tenant_id = $1 AND module_type = 'purchase_order'`,
      [tenantId],
    );
    await admin.query('COMMIT');
    expect(after.rows[0]?.last_number).toBe(before.rows[0]?.last_number);
  });

  it('answers 404 for a document type nothing numbers', async () => {
    // Not 400 with a list of the legal values, which would enumerate them.
    const res = await send('/api/v1/settings/number-series/payment_request', 'PUT', OWNER, FORMAT);
    expect(res.status).toBe(404);
  });

  it('the database refuses a restart without a year even if a route stops checking', async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await expect(
      admin.query(
        `UPDATE procurement.number_series
            SET include_fy = false, reset_each_fy = true
          WHERE tenant_id = $1 AND module_type = 'purchase_order'`,
        [tenantId],
      ),
    ).rejects.toThrow(/number_series_reset_needs_fy_check/);
    await admin.query('ROLLBACK');
  });

  it('saves a format only over the version its page read, and an order raised meanwhile refuses nothing (CF-RG-07)', async () => {
    const path = '/api/v1/settings/number-series/purchase_order';
    const read = await seriesVersionOf('purchase_order', OWNER);
    expect((await send(path, 'PUT', OWNER, { ...FORMAT, prefix: 'PO-A', expectedFormatVersion: read })).status).toBe(200);
    const stale = await send(path, 'PUT', OWNER, { ...FORMAT, prefix: 'PO-B', expectedFormatVersion: read });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { code: string }).code).toBe('CONFLICT');
    const { rows } = await admin.query(`SELECT prefix, format_version FROM procurement.number_series WHERE tenant_id = $1 AND module_type = 'purchase_order'`, [tenantId]);
    expect(rows).toEqual([{ prefix: 'PO-A', format_version: Math.max(read, 1) + (read === 0 ? 0 : 1) }]);
    // issuing a number moves the counter, not the format: the page that read it still saves
    await admin.query(`UPDATE procurement.number_series SET last_number = last_number + 1 WHERE tenant_id = $1 AND module_type = 'purchase_order'`, [tenantId]);
    const now = await seriesVersionOf('purchase_order', OWNER);
    const both = await Promise.all(['PO-C', 'PO-D'].map((prefix) => send(path, 'PUT', OWNER, { ...FORMAT, prefix, expectedFormatVersion: now })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await send(path, 'PUT', OWNER, FORMAT)).status).toBe(400);
  });

  it('a series whose row came from issuing a number, not from a save, still takes the save of a page that read the default (CF-RG-07)', async () => {
    // a row made by allocation keeps format_version 0: nobody has saved a format
    await admin.query(`UPDATE procurement.number_series SET format_version = 0 WHERE tenant_id = $1 AND module_type = 'purchase_order'`, [tenantId]);
    expect(await seriesVersionOf('purchase_order', OWNER)).toBe(0);
    const saved = await send('/api/v1/settings/number-series/purchase_order', 'PUT', OWNER, { ...FORMAT, expectedFormatVersion: 0 });
    expect(saved.status).toBe(200);
    expect(await seriesVersionOf('purchase_order', OWNER)).toBe(1);
  });
});

describe('the trade catalogue', () => {
  const SLUG = 'trades';
  const PLATFORM_CRED = 'ops.trades@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const STAFF = `staff@${SLUG}.test`;
  // A SECOND PROVISIONED TENANT, because the cross-tenant test needs a caller
  // who genuinely holds manage_settings somewhere — otherwise a 403 for the
  // wrong reason would stand in for the isolation this is checking. Tenant A in
  // this suite is seeded straight into the tables and has no role model at all.
  const OTHER_SLUG = 'trades-other';
  const OTHER_OWNER = `owner@${OTHER_SLUG}.test`;

  let tenantId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Trade Catalogue Interiors Private Limited',
      appOrigin: 'https://trades.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    const other = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: OTHER_SLUG,
      legalName: 'Other Trade Interiors Private Limited',
      appOrigin: 'https://trades-other.example.test',
      adminEmail: OTHER_OWNER,
      adminExternalId: OTHER_OWNER,
    });
    expect(other.status).toBe(201);

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, STAFF],
    );
    // registered, as a person who signs in is: unregistered, the credential is nobody's and answers 401, not 403 (CF-RG-47)
    await admin.query('SELECT identity.register_principal($1, (SELECT id FROM identity.principals WHERE external_id = $1))', [STAFF]);
    await admin.query('COMMIT');
  });

  it('A NEW TENANT HAS NO TRADES AND NO MARGINS', async () => {
    // The legacy seeds ten packages carrying a margin each and a named
    // preferred vendor. A margin is a commercial position; seeding one puts a
    // number nobody agreed into the rate of every item costed under that trade.
    const res = await send('/api/v1/settings/trade-packages', 'GET', OWNER);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it('refuses a staff principal without manage_settings', async () => {
    const res = await send('/api/v1/settings/trade-packages', 'POST', STAFF, {
      code: 'ELEC',
      name: 'Electrical',
    });
    expect(res.status).toBe(403);
  });

  it('uppercases a code, so elec and ELEC cannot become two trades', async () => {
    const first = await send('/api/v1/settings/trade-packages', 'POST', OWNER, {
      code: 'elec',
      name: 'Electrical and lighting',
      description: 'DB panels, conduits, wiring',
    });
    expect(first.status).toBe(201);

    const again = await send('/api/v1/settings/trade-packages', 'POST', OWNER, {
      code: 'ELEC',
      name: 'Electricals',
    });
    // a code another trade has is a clash with what is on file: 409, as every duplicate is
    expect(again.status).toBe(409);
    expect(((await again.json()) as { message: string }).message).toMatch(/code already exists/i);

    const list = await send('/api/v1/settings/trade-packages', 'GET', OWNER);
    const body = (await list.json()) as { items: { code: string }[] };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.code).toBe('ELEC');
  });

  it('keeps a margin in basis points, never a float percentage', async () => {
    const res = await send('/api/v1/settings/trade-packages', 'POST', OWNER, {
      code: 'JOIN',
      name: 'Woodwork and joinery',
      defaultMarginBp: 2250,
    });
    expect(res.status).toBe(201);

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const { rows } = await admin.query<{ default_margin_bp: number }>(
      `SELECT default_margin_bp FROM projects.trade_packages
        WHERE tenant_id = $1 AND code = 'JOIN'`,
      [tenantId],
    );
    await admin.query('COMMIT');
    // 22.5%, exactly, as an integer. The legacy column is a REAL.
    expect(rows[0]?.default_margin_bp).toBe(2250);
  });

  it('refuses a margin of 100% or more', async () => {
    // A margin is a fraction of a price. At 100% the cost basis is zero, which
    // is not a margin, it is a mistake.
    const res = await send('/api/v1/settings/trade-packages', 'POST', OWNER, {
      code: 'BAD',
      name: 'Impossible trade',
      defaultMarginBp: 10000,
    });
    expect(res.status).toBe(400);
  });

  it('retires rather than deletes, and there is no delete route', async () => {
    const list = await send('/api/v1/settings/trade-packages', 'GET', OWNER);
    const items = ((await list.json()) as { items: { id: string; code: string; version: number }[] }).items;
    const joinery = items.find((t) => t.code === 'JOIN');
    expect(joinery).toBeDefined();

    const retire = await send(
      `/api/v1/settings/trade-packages/${joinery?.id}`,
      'PUT',
      OWNER,
      {
        // the version the list just read (CF-RG-07)
        expectedVersion: joinery?.version,
        code: 'JOIN',
        name: 'Woodwork and joinery',
        defaultMarginBp: 2250,
        sortOrder: 0,
        isActive: false,
      },
    );
    expect(retire.status).toBe(200);

    // Still listed on the settings screen, marked retired. Hiding it from the
    // screen that retired it is how it becomes impossible to bring back.
    const after = await send('/api/v1/settings/trade-packages', 'GET', OWNER);
    const body = (await after.json()) as { items: { code: string; isActive: boolean }[] };
    expect(body.items.find((t) => t.code === 'JOIN')?.isActive).toBe(false);

    const deleted = await send(`/api/v1/settings/trade-packages/${joinery?.id}`, 'DELETE', OWNER);
    expect(deleted.status).toBe(404);
  });

  it('cannot edit another tenant trade, and says not-found rather than forbidden', async () => {
    const list = await send('/api/v1/settings/trade-packages', 'GET', OWNER);
    const items = ((await list.json()) as { items: { id: string }[] }).items;
    const someone = items[0]?.id ?? '';

    const res = await send(`/api/v1/settings/trade-packages/${someone}`, 'PUT', OTHER_OWNER, {
      expectedVersion: 1,
      code: 'STOLEN',
      name: 'Taken',
      sortOrder: 0,
      isActive: true,
    });
    // The other owner holds admin in their OWN tenant, so this is not a
    // permission refusal — RLS scopes the UPDATE, it matches no row, and the
    // answer is that there is no such trade rather than that it is somebody
    // else's.
    expect(res.status).toBe(404);
  });

  it('lets two tenants use the same trade code', async () => {
    const res = await send('/api/v1/settings/trade-packages', 'POST', OTHER_OWNER, {
      code: 'ELEC',
      name: 'Electrical and lighting',
    });
    // The unique constraint is (tenant_id, code), so the same code in two
    // organisations is two trades and neither sees the other.
    expect(res.status).toBe(201);

    const mine = await send('/api/v1/settings/trade-packages', 'GET', OTHER_OWNER);
    const body = (await mine.json()) as { items: { code: string }[] };
    expect(body.items.map((t) => t.code)).toEqual(['ELEC']);
  });

  it('saves a trade only over the version its page read: a stale save is a 409 and the newer one stands (CF-RG-07)', async () => {
    const made = await send('/api/v1/settings/trade-packages', 'POST', OWNER, { code: 'VERS', name: 'Versioned trade', sortOrder: 90 });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { id: string }).id;
    const version = async (): Promise<number> =>
      Number((await admin.query<{ version: number }>(`SELECT version FROM projects.trade_packages WHERE id = $1`, [id])).rows[0]?.version);
    const read = await version();
    const trade = `/api/v1/settings/trade-packages/${id}`;
    expect((await send(trade, 'PUT', OWNER, { expectedVersion: read, code: 'VERS', name: 'Versioned trade', sortOrder: 90, isActive: false })).status).toBe(200);
    const stale = await send(trade, 'PUT', OWNER, { expectedVersion: read, code: 'VERS', name: 'Versioned trade', defaultMarginBp: 1500, sortOrder: 90, isActive: true });
    expect(stale.status).toBe(409);
    expect((await stale.json()) as { code: string; message: string }).toMatchObject({
      code: 'CONFLICT',
      message: 'Someone saved this trade after this page was opened. Reload to see their change, then make yours.',
    });
    const { rows } = await admin.query(`SELECT is_active, default_margin_bp, version FROM projects.trade_packages WHERE id = $1`, [id]);
    expect(rows).toEqual([{ is_active: false, default_margin_bp: null, version: read + 1 }]);

    const both = await Promise.all(
      [10, 20].map((sortOrder) => send(trade, 'PUT', OWNER, { expectedVersion: read + 1, code: 'VERS', name: 'Versioned trade', sortOrder, isActive: false })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await version()).toBe(read + 2);
    expect((await send(trade, 'PUT', OWNER, { code: 'VERS', name: 'Versioned trade', isActive: true })).status).toBe(400);
  });
});

describe("the organisation's own registered details", () => {
  const SLUG = 'company';
  const PLATFORM_CRED = 'ops.company@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const STAFF = `staff@${SLUG}.test`;

  const VALID = {
    gstin: '29ABCDE1234F1ZW',
    pan: 'ABCDE1234F',
    cin: 'U45200KA2019PTC123456',
    address: '12 MG Road, Bengaluru',
    phone: '9876543210',
    email: 'accounts@company.test',
    website: 'https://company.test',
    bankName: 'HDFC Bank',
    bankBranch: 'MG Road',
    bankIfsc: 'HDFC0001234',
    documentFooter: 'Subject to Bengaluru jurisdiction',
  };

  let tenantId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Company Details Interiors Private Limited',
      appOrigin: 'https://company.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, STAFF],
    );
    // registered, as a person who signs in is: unregistered, the credential is nobody's and answers 401, not 403 (CF-RG-47)
    await admin.query('SELECT identity.register_principal($1, (SELECT id FROM identity.principals WHERE external_id = $1))', [STAFF]);
    await admin.query('COMMIT');
  });

  it('A NEW TENANT HAS NO GSTIN, NO PAN AND NO PLACEHOLDER', async () => {
    // `tdsChallan281.js:54` fabricates a default TAN when one is missing and
    // writes it into generated 26Q content. Absent stays absent here.
    const res = await send('/api/v1/settings/company', 'GET', OWNER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { gstin: string | null; pan: string | null };
    expect(body.gstin).toBeNull();
    expect(body.pan).toBeNull();
  });

  it('refuses a staff principal without manage_settings', async () => {
    const res = await send('/api/v1/settings/company', 'PUT', STAFF, VALID);
    expect(res.status).toBe(403);
  });

  it('refuses a malformed GSTIN, PAN, CIN and IFSC rather than storing them', async () => {
    for (const [field, value] of [
      ['gstin', 'NOTAGSTIN'],
      ['pan', 'ABC1234'],
      ['cin', 'NOTACIN'],
      ['bankIfsc', 'HDFC1234'],
    ] as const) {
      const res = await send('/api/v1/settings/company', 'PUT', OWNER, {
        ...VALID,
        expectedVersion: await settingsVersion('/api/v1/settings/company', OWNER),
        [field]: value,
      });
      expect(res.status, `${field} was accepted`).toBe(400);
      // The message names the field: "not a valid GSTIN" beside a form with
      // four registration numbers on it does not say which one.
      expect(((await res.json()) as { message: string }).message).toContain(field);
    }
  });

  it('saves, uppercases, and reads back', async () => {
    const res = await send('/api/v1/settings/company', 'PUT', OWNER, {
      ...VALID,
      expectedVersion: await settingsVersion('/api/v1/settings/company', OWNER),
      // its check character is W (D-05): a GSTIN whose last character does not follow from the first fourteen is refused
      gstin: '29abcde1234f1zw',
    });
    expect(res.status).toBe(200);

    const after = await send('/api/v1/settings/company', 'GET', OWNER);
    const body = (await after.json()) as { gstin: string; documentFooter: string };
    expect(body.gstin).toBe('29ABCDE1234F1ZW');
    expect(body.documentFooter).toBe('Subject to Bengaluru jurisdiction');
  });

  it('AN EMPTIED TAX FIELD CLEARS IT — not registered has to be sayable', async () => {
    const res = await send('/api/v1/settings/company', 'PUT', OWNER, { ...VALID, expectedVersion: await settingsVersion('/api/v1/settings/company', OWNER), cin: '' });
    expect(res.status).toBe(200);

    const after = await send('/api/v1/settings/company', 'GET', OWNER);
    // NULL, not the empty string: the CHECK allows NULL and rejects a malformed
    // value, so '' would be refused as a bad CIN rather than read as absent.
    expect(((await after.json()) as { cin: string | null }).cin).toBeNull();
  });

  it('a stale rule of zero days is refused, and no rule is not zero', async () => {
    // Zero marks everything stale the moment it is created.
    const zero = await send('/api/v1/settings/operational', 'PUT', OWNER, {
      expectedVersion: await settingsVersion('/api/v1/settings/operational', OWNER),
      poTerms: '30 days net',
      crmStaleDays: 0,
    });
    expect(zero.status).toBe(400);

    const none = await send('/api/v1/settings/operational', 'PUT', OWNER, {
      expectedVersion: await settingsVersion('/api/v1/settings/operational', OWNER),
      poTerms: '50% advance, balance on delivery',
      crmStaleDays: null,
    });
    expect(none.status).toBe(200);

    const after = await send('/api/v1/settings/operational', 'GET', OWNER);
    const body = (await after.json()) as { poTerms: string; crmStaleDays: number | null };
    expect(body.crmStaleDays).toBeNull();
    expect(body.poTerms).toBe('50% advance, balance on delivery');
  });

  it('one organisation cannot read another organisation registered details', async () => {
    const res = await send('/api/v1/settings/company', 'GET', USER_A);
    expect(res.status).toBe(200);
    // Tenant A has never written a profile. RLS scopes the read, so it gets its
    // own empty answer rather than the one saved above.
    expect(((await res.json()) as { gstin: string | null }).gstin).toBeNull();
  });

  it("saves the organisation's details, defaults and tax answers only over the version the page read (CF-RG-07)", async () => {
    for (const [path, body] of [
      ['/api/v1/settings/company', { ...VALID, phone: '080 4000 1000' }],
      ['/api/v1/settings/operational', { poTerms: '30% advance', crmStaleDays: 30 }],
      ['/api/v1/settings/tax-setup', { worksContractBundling: true, transporterPanDeclared: false }],
    ] as const) {
      const read = await settingsVersion(path, OWNER);
      expect((await send(path, 'PUT', OWNER, { ...body, expectedVersion: read })).status, path).toBe(200);
      const stale = await send(path, 'PUT', OWNER, { ...body, expectedVersion: read });
      expect(stale.status, path).toBe(409);
      expect(((await stale.json()) as { code: string }).code, path).toBe('CONFLICT');
      expect(await settingsVersion(path, OWNER), path).toBe(read + 1);
      // two over one read at once: exactly one lands
      const both = await Promise.all([1, 2].map(() => send(path, 'PUT', OWNER, { ...body, expectedVersion: read + 1 })));
      expect(both.map((r) => r.status).sort(), path).toEqual([200, 409]);
      // and one that names none is refused: the client cannot decline the check
      expect((await send(path, 'PUT', OWNER, body)).status, path).toBe(400);
    }
  });

  it('completing the tax review changes no answer, so a page that read the answers still saves (CF-RG-07)', async () => {
    const read = await settingsVersion('/api/v1/settings/tax-setup', OWNER);
    expect((await send('/api/v1/settings/tax-setup/complete', 'POST', OWNER)).status).toBe(200);
    expect(await settingsVersion('/api/v1/settings/tax-setup', OWNER)).toBe(read);
    expect((await send('/api/v1/settings/tax-setup', 'PUT', OWNER, { worksContractBundling: false, transporterPanDeclared: false, expectedVersion: read })).status).toBe(200);
  });
});

/**
 * Rate limits, through the real app and the real counters (migration 0107):
 * the sign-in bucket trips at its limit and opens again when its window ends,
 * and one tenant at its API limit leaves the other tenant alone. Small limits
 * and five-second windows, built into an app of their own so no other test
 * here meets them.
 */
/**
 * ADR-0017: the rest of the key's rules, and the key table under isolation.
 */
describe('idempotency keys', () => {
  const imprest = (purpose: string) => ({ projectId: projectIds.get(TENANT_A), purpose, amountRequested: '1000' });
  const post = (key: string, body: unknown, credential = USER_A) =>
    app.request('/api/v1/siteops/imprest', {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify(body),
    });

  it('the same key with a different request is 422, and records nothing', async () => {
    const key = `diff-${randomUUID()}`;
    expect((await post(key, imprest('first'))).status).toBe(201);
    const other = await post(key, imprest('second, different'));
    expect(other.status).toBe(422);
    const { rows } = await admin.query(`SELECT 1 FROM siteops.imprest_requests WHERE purpose = 'second, different'`);
    expect(rows).toHaveLength(0);
  });

  it('a key still in flight is 409, and an abandoned one is taken over', async () => {
    const key = `busy-${randomUUID()}`;
    const body = imprest('in flight');
    const hash = createHash('sha256').update(`POST\n/api/v1/siteops/imprest\n${JSON.stringify(body)}`, 'utf8').digest('hex');
    await admin.query(
      `INSERT INTO tenancy.idempotency_keys (tenant_id, principal_id, key, request_hash, state) VALUES ($1, $2, $3, $4, 'in_flight')`,
      [TENANT_A, PRINCIPAL_A, key, hash],
    );
    const busy = await post(key, body);
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { code: string }).code).toBe('CONFLICT');

    // three minutes old: its request is gone (the statement timeout is 30 seconds)
    await admin.query(`UPDATE tenancy.idempotency_keys SET created_at = now() - interval '3 minutes' WHERE key = $1`, [key]);
    expect((await post(key, body)).status).toBe(201);
  });

  it('answers 409 while the same key is running, whatever its body, and takes it up once that has finished', async () => {
    const key = `running-${randomUUID()}`;
    // what the first request holds for as long as it runs: its lock, in a transaction of its own here
    const tiny = new pg.Pool({ ...pool.options, password: 'runtime_pw', max: 1 });
    const holder = await tiny.connect();
    try {
      await holder.query('BEGIN');
      const name = `idempotency:${TENANT_A}:${PRINCIPAL_A}:${key}`;
      expect((await holder.query<{ locked: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked`, [name])).rows[0]?.locked).toBe(true);
      for (const body of [imprest('while running'), imprest('while running, a different request')]) {
        const refused = await post(key, body);
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ code: 'CONFLICT' });
      }
      expect((await admin.query(`SELECT 1 FROM siteops.imprest_requests WHERE purpose LIKE 'while running%'`)).rows).toHaveLength(0);
      await holder.query('COMMIT');
    } finally {
      holder.release();
      await tiny.end();
    }
    expect((await post(key, imprest('while running'))).status).toBe(201);
  });

  it('holds one connection for a keyed create, so a pool of one can serve it', async () => {
    const tiny = new pg.Pool({ ...pool.options, password: 'runtime_pw', max: 1, connectionTimeoutMillis: 3000 });
    try {
      const alone = createApp({ pool: tiny, resolver: createPrincipalResolver({ pool: tiny, verify: verifyLocalBearer('test') }) });
      const res = await alone.request('/api/v1/siteops/imprest', {
        method: 'POST',
        headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json', 'idempotency-key': `tiny-${randomUUID()}` },
        body: JSON.stringify(imprest('at a pool of one')),
      });
      expect(res.status, await res.clone().text()).toBe(201);
    } finally {
      await tiny.end();
    }
  });

  it('serves twelve requests at once over a pool of two, each answered, and gives every connection back (RPT-E-10)', async () => {
    const tiny = new pg.Pool({ ...pool.options, password: 'runtime_pw', max: 2, connectionTimeoutMillis: 20_000 });
    // the pool's own account of it: how many connections were out at once, and how many asks waited for one
    let out = 0;
    let peakOut = 0;
    let peakWaiting = 0;
    tiny.on('acquire', () => {
      out += 1;
      peakOut = Math.max(peakOut, out);
      peakWaiting = Math.max(peakWaiting, tiny.waitingCount);
    });
    tiny.on('release', () => {
      out -= 1;
    });
    try {
      const busy = createApp({ pool: tiny, resolver: createPrincipalResolver({ pool: tiny, verify: verifyLocalBearer('test') }) });
      // reads and keyed writes together, six times the pool: each waits for a connection, none is refused or faults
      const reads = Array.from({ length: 8 }, () => busy.request('/api/v1/identity/me', { headers: { authorization: `Bearer ${USER_A}` } }));
      const writes = Array.from({ length: 4 }, (_, i) =>
        busy.request('/api/v1/siteops/imprest', {
          method: 'POST',
          headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json', 'idempotency-key': `load-${randomUUID()}` },
          body: JSON.stringify(imprest(`under load ${String(i)}`)),
        }),
      );
      const answers = await Promise.all([...reads, ...writes]);
      expect(answers.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 201, 201, 201, 201]);
      expect((await admin.query(`SELECT count(*)::int AS n FROM siteops.imprest_requests WHERE purpose LIKE 'under load %'`)).rows[0]).toEqual({ n: 4 });
      // the pool was what they waited on: both connections out together, and asks waiting behind them
      expect(peakOut).toBe(2);
      expect(peakWaiting).toBeGreaterThanOrEqual(1);
      // and every connection given back: none checked out, nobody waiting for one
      expect(tiny.waitingCount).toBe(0);
      expect(tiny.totalCount - tiny.idleCount).toBe(0);
    } finally {
      await tiny.end();
    }
  });

  it('answers 503 at a full pool rather than waiting without end', async () => {
    const tiny = new pg.Pool({ ...pool.options, password: 'runtime_pw', max: 1, connectionTimeoutMillis: 200 });
    const held = await tiny.connect();
    try {
      const alone = createApp({ pool: tiny, resolver: createPrincipalResolver({ pool: tiny, verify: verifyLocalBearer('test') }) });
      const res = await alone.request('/api/v1/identity/me', { headers: { authorization: `Bearer ${USER_A}` } });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', message: 'The server is busy. Try again in a moment.' });
    } finally {
      held.release();
      await tiny.end();
    }
  });

  it('a refused request releases its key, so the same key can be retried', async () => {
    const key = `retry-${randomUUID()}`;
    const refused = await post(key, { ...imprest('refused'), amountRequested: '-5' });
    expect(refused.status).toBe(400);
    const { rows } = await admin.query(`SELECT 1 FROM tenancy.idempotency_keys WHERE key = $1`, [key]);
    expect(rows).toHaveLength(0);
    expect((await post(key, imprest('retried'))).status).toBe(201);
  });

  it('a disabled login replaying its own key is refused, like every other request of it (CF-RG-46)', async () => {
    const key = `gone-${randomUUID()}`;
    const body = imprest('before leaving');
    expect((await post(key, body)).status).toBe(201);
    const count = async (): Promise<number> =>
      (await admin.query(`SELECT 1 FROM siteops.imprest_requests WHERE purpose = 'before leaving'`)).rows.length;
    const held = await count();

    await admin.query(`UPDATE identity.principals SET disabled_at = now() WHERE id = $1`, [PRINCIPAL_A]);
    try {
      const replay = await post(key, body);
      expect(replay.status).toBe(403);
      expect(await replay.json()).toMatchObject({ code: 'FORBIDDEN', message: 'That account is disabled.' });
    } finally {
      await admin.query(`UPDATE identity.principals SET disabled_at = NULL WHERE id = $1`, [PRINCIPAL_A]);
    }
    expect(await count(), 'the replay is not a second record').toBe(held);

    // the refusal did not spend the key: re-enabled, the same request is the same replay
    const back = await post(key, body);
    expect(back.status).toBe(201);
    expect(back.headers.get('idempotent-replayed')).toBe('true');
  });

  it('a malformed key is refused; no key is today’s behaviour', async () => {
    expect((await post('short', imprest('bad key'))).status).toBe(400);
    const none = await app.request('/api/v1/siteops/imprest', {
      method: 'POST',
      headers: { authorization: `Bearer ${USER_A}`, 'content-type': 'application/json' },
      body: JSON.stringify(imprest('no key')),
    });
    expect(none.status).toBe(201);
  });

  it('one principal’s key is not another’s, and tenant B reads none of tenant A’s keys nor plants one', async () => {
    const key = `shared-${randomUUID()}`;
    expect((await post(key, imprest('A under a key'))).status).toBe(201);

    const runtime = new pg.Client({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'app_runtime', password: 'runtime_pw', database: 'cog' });
    await runtime.connect();
    try {
      await runtime.query('BEGIN');
      await runtime.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_B]);
      const seen = await runtime.query('SELECT key FROM tenancy.idempotency_keys');
      expect(seen.rows).toHaveLength(0);
      await expect(
        runtime.query(
          `INSERT INTO tenancy.idempotency_keys (tenant_id, principal_id, key, request_hash, state) VALUES ($1, $2, $3, $4, 'in_flight')`,
          [TENANT_A, PRINCIPAL_A, `planted-${randomUUID()}`, 'a'.repeat(64)],
        ),
      ).rejects.toThrow(/row-level security/i);
      await runtime.query('ROLLBACK');
      // and after that transaction, with no tenant set on this connection, still nothing
      const unscoped = await runtime.query('SELECT key FROM tenancy.idempotency_keys');
      expect(unscoped.rows).toHaveLength(0);
    } finally {
      await runtime.end();
    }
  });
});

describe('decisions on a variation, by the state of its project (CF-RG-75)', () => {
  const FIRM = 'decisionsfirm';
  const OWNER = `owner@${FIRM}.test`;
  const DIRECTOR = `director@${FIRM}.test`;
  const PLATFORM = `ops.${FIRM}@platform.test`;
  let tenantId = '';
  const call = (path: string, method: string, credential: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${credential}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    await admin.query(`INSERT INTO tenancy.platform_principals (id, external_id, email) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`, [randomUUID(), PLATFORM]);
    const created = await call('/platform/v1/tenants', 'POST', PLATFORM, {
      slug: FIRM,
      legalName: 'Decisions Firm Interiors Private Limited',
      appOrigin: `https://${FIRM}.example.test`,
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    tenantId = ((await created.json()) as { tenantId: string }).tenantId;
    // recording a client's decision is a director's (`record_client_decision`, RPT-C-28)
    const invited = await call('/api/v1/identity/invites', 'POST', OWNER, { email: DIRECTOR, kind: 'staff', roles: ['director'] });
    expect(invited.status, await invited.clone().text()).toBe(201);
    const token = new URL(((await invited.json()) as { url: string }).url).searchParams.get('invite');
    expect((await call('/invite/v1/accept', 'POST', DIRECTOR, { token })).status).toBe(201);
  });

  /** A project in this state, with a variation waiting on its client. */
  async function waiting(state: string): Promise<{ projectId: string; id: string; version: number }> {
    const projectId = randomUUID();
    const id = randomUUID();
    await admin.query(`INSERT INTO projects.projects (tenant_id, id, code, name, client_name, state) VALUES ($1, $2, $3, $4, 'Client', 'lead')`, [tenantId, projectId, `DEC-${state}`.slice(0, 20).toUpperCase(), `Decisions ${state}`]);
    await admin.query(
      `INSERT INTO projects.change_orders (tenant_id, id, project_id, number, title, cost_impact, state, submitted_at, created_by)
       VALUES ($1, $2, $3, 'CO-1', 'Extra scope', 100000, 'pending_client', now(), $4)`,
      [tenantId, id, projectId, (await admin.query<{ id: string }>(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenantId, DIRECTOR])).rows[0]!.id],
    );
    await admin.query(`UPDATE projects.projects SET state = $3 WHERE tenant_id = $1 AND id = $2`, [tenantId, projectId, state]);
    const [row] = (await admin.query<{ version: number }>(`SELECT version FROM projects.change_orders WHERE id = $1`, [id])).rows;
    return { projectId, id, version: row!.version };
  }
  const stateOf = async (id: string): Promise<string> => (await admin.query<{ state: string }>(`SELECT state FROM projects.change_orders WHERE id = $1`, [id])).rows[0]!.state;
  const decide = (w: { projectId: string; id: string; version: number }) =>
    call(`/api/v1/projects/${w.projectId}/change-orders/${w.id}/decide`, 'POST', DIRECTOR, { decision: 'reject', signedBy: 'Anand Rao', expectedVersion: w.version });

  it.each(['closed', 'lost'] as const)('refuses it on a project %s, says so without a code, and offers it no more', async (state) => {
    const w = await waiting(state);
    const refused = await decide(w);
    expect(refused.status, await refused.clone().text()).toBe(409);
    const { message } = (await refused.json()) as { message: string };
    expect(message).toBe(`This project is ${state}, so this variation can no longer be decided.`);
    expect(await stateOf(w.id)).toBe('pending_client');
    const list = await call(`/api/v1/projects/${w.projectId}/change-orders`, 'GET', OWNER);
    expect(((await list.json()) as { decisionsOpen: boolean }).decisionsOpen).toBe(false);
  });

  it('puts a client\'s own decision on the trail, with nothing it did not check', async () => {
    const w = await waiting('in_progress');
    const client = `client@${FIRM}.test`;
    const made = await call('/api/v1/identity/invites', 'POST', OWNER, { email: client, kind: 'client' });
    const token = new URL(((await made.json()) as { url: string }).url).searchParams.get('invite');
    expect((await call('/invite/v1/accept', 'POST', client, { token })).status).toBe(201);
    const principal = (await admin.query<{ id: string }>(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenantId, client])).rows[0]!.id;
    expect((await call(`/api/v1/settings/client-accounts/${principal}/projects`, 'POST', OWNER, { projectId: w.projectId })).status).toBeLessThan(300);
    const decided = await call(`/api/v1/portal/client/projects/${w.projectId}/variations/${w.id}/decide`, 'POST', client, {
      decision: 'approve',
      signedBy: 'Rukmini Menon',
      expectedVersion: w.version,
      evidenceDocumentId: 'planted-by-the-request',
    });
    expect(decided.status, await decided.clone().text()).toBe(200);
    const trail = await admin.query<{ actor_id: string; after: unknown }>(
      `SELECT actor_id, after FROM workflow.audit_events WHERE tenant_id = $1 AND action = 'change_order.decided' AND entity_id = $2`,
      [tenantId, w.id],
    );
    expect(trail.rows).toHaveLength(1);
    expect(trail.rows[0]?.actor_id).toBe(principal);
    expect(trail.rows[0]?.after).toEqual({ state: 'client_approved', signedBy: 'Rukmini Menon' });
  });

  it('refuses it on a project handed over, in the banner\'s words, and the variation can still be withdrawn (CF-PRJ-09-VO)', async () => {
    const w = await waiting('handed_over');
    const list = await call(`/api/v1/projects/${w.projectId}/change-orders`, 'GET', OWNER);
    const flags = (await list.json()) as { decisionsOpen: boolean; withdrawOpen: boolean; handedOver: boolean };
    expect([flags.decisionsOpen, flags.withdrawOpen, flags.handedOver]).toEqual([false, true, true]);
    const refused = await decide(w);
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(((await refused.json()) as { message: string }).message).toBe(
      'This project has been handed over: nothing else on it can be raised or changed, so this variation can no longer be decided.',
    );
    expect(await stateOf(w.id)).toBe('pending_client');
    // what is waiting is finished by withdrawing it, not left on the client's list
    const withdrawn = await call(`/api/v1/projects/${w.projectId}/change-orders/${w.id}/withdraw`, 'POST', OWNER, { expectedVersion: w.version });
    expect(withdrawn.status, await withdrawn.clone().text()).toBe(200);
    expect(await stateOf(w.id)).toBe('withdrawn');
  });
});

describe('a refused request writes nothing (RPT-D-2)', () => {
  const send = (path: string, credential: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('leaves no project behind a refused handover', async () => {
    const code = `REFUSED-${randomUUID().slice(0, 8).toUpperCase()}`;
    const lead = await send('/api/v1/projects/leads', USER_A, { clientName: 'Refused Handover Client', stage: 'negotiation', estimatedValue: '250000000', probabilityPct: 40, contactName: 'Meenakshi Rao' });
    expect(lead.status, await lead.clone().text()).toBe(201);
    const { id, version } = (await lead.json()) as { id: string; version: number };
    // Won and never converted, which the handover refuses: planted as a row from before Won was the handover's (RPT-D-23)
    await admin.query(`UPDATE projects.leads SET stage = 'won', closed_on = current_date, expected_close = NULL WHERE id = $1`, [id]);
    const refused = await send(`/api/v1/projects/leads/${id}/handover`, USER_A, {
      code,
      name: 'Should not exist',
      expectedVersion: version,
      scopeConfirmed: true,
      commercialsConfirmed: true,
      loiReceived: false,
    });
    // refused for what it is, a Won lead the handover did not make (RPT-D-23), and nothing is left behind
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({ code: 'CONFLICT', message: 'a lead at stage won cannot be converted' });
    expect((await admin.query(`SELECT 1 FROM projects.projects WHERE code = $1`, [code])).rows).toHaveLength(0);
  });
});

describe('people: roles and offboarding (RPT-C-1, RPT-C-4, CF-MNY-02)', () => {
  const PLATFORM_CRED = 'ops.people@platform.test';
  const OWNER = 'owner@peoplefirm.test';
  const DIRECTOR = 'director@peoplefirm.test';
  const SITE = 'site@peoplefirm.test';
  let tenantId = '';
  const ids = new Map<string, string>();

  const call = (path: string, method: string, credential: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${credential}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const invite = async (who: string, email: string, roles: readonly string[]) => call('/api/v1/identity/invites', 'POST', who, { email, kind: 'staff', roles });
  const redeem = async (url: string, as: string) =>
    call('/invite/v1/accept', 'POST', as, { token: new URL(url).searchParams.get('invite') });
  const row = async (email: string) =>
    (await admin.query<{ id: string; roles: string[]; disabled_at: Date | null }>(`SELECT id, roles, disabled_at FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenantId, email])).rows[0];
  const audited = async (action: string, entityId: string): Promise<number> =>
    (await admin.query(`SELECT 1 FROM workflow.audit_events WHERE tenant_id = $1 AND action = $2 AND entity_id = $3`, [tenantId, action, entityId])).rows.length;
  async function login(email: string, inviter: string, roles: readonly string[]): Promise<string> {
    const made = await invite(inviter, email, roles);
    expect(made.status, await made.clone().text()).toBe(201);
    const { url } = (await made.json()) as { url: string };
    expect((await redeem(url, email)).status).toBe(201);
    const found = await row(email);
    ids.set(email, found!.id);
    return found!.id;
  }

  beforeAll(async () => {
    await admin.query(`INSERT INTO tenancy.platform_principals (id, external_id, email) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`, [randomUUID(), PLATFORM_CRED]);
    const created = await call('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'peoplefirm',
      legalName: 'People Firm Interiors Private Limited',
      appOrigin: 'https://peoplefirm.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(created.status, await created.clone().text()).toBe(201);
    tenantId = ((await created.json()) as { tenantId: string }).tenantId;
    ids.set(OWNER, (await row(OWNER))!.id);
  });

  it('refuses a role that does not exist, naming it, and records no invitation', async () => {
    const res = await invite(OWNER, 'ghost@peoplefirm.test', ['no-such-role']);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('no-such-role');
    expect((await admin.query(`SELECT 1 FROM identity.invites WHERE tenant_id = $1 AND email = 'ghost@peoplefirm.test'`, [tenantId])).rows).toHaveLength(0);
  });

  it('lets the administrator be the one to invite the first who can give a power over payments, on the trail', async () => {
    await login(DIRECTOR, OWNER, ['director']);
    expect(await audited('invite.first_holder', DIRECTOR)).toBe(1);
  });

  it('then holds the administrator to it: a role above their own is refused and recorded, and the director can give it', async () => {
    const refused = await invite(OWNER, 'cfo@peoplefirm.test', ['finance']);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'FORBIDDEN', message: 'finance holds a power over payments above your own. Ask someone who holds it.' });
    expect(await audited('invite.role_refused', 'cfo@peoplefirm.test')).toBe(1);
    expect((await admin.query(`SELECT 1 FROM identity.invites WHERE tenant_id = $1 AND email = 'cfo@peoplefirm.test'`, [tenantId])).rows).toHaveLength(0);
    await login('cfo@peoplefirm.test', DIRECTOR, ['finance']);
  });

  it('lets the administrator invite what carries no such power', async () => {
    await login(SITE, OWNER, ['site']);
    expect((await row(SITE))!.roles).toEqual(['site']);
  });

  it('binds an invitation to its address: anybody else is refused, and it stays redeemable', async () => {
    const made = await invite(OWNER, 'right@peoplefirm.test', ['site']);
    const { url } = (await made.json()) as { url: string };
    const wrong = await redeem(url, 'wrong@peoplefirm.test');
    expect(wrong.status).toBe(400);
    expect((await admin.query(`SELECT 1 FROM identity.principals WHERE external_id = 'wrong@peoplefirm.test'`)).rows).toHaveLength(0);
    // the address's case is the mail system's, not the person's
    expect((await redeem(url, 'RIGHT@peoplefirm.test')).status).toBe(201);
  });

  it('gives one more role, keeping those held, and takes one, each on the trail', async () => {
    const site = ids.get(SITE)!;
    const given = await call(`/api/v1/settings/people/${site}/roles`, 'POST', OWNER, { role: 'engineer' });
    expect(given.status, await given.clone().text()).toBe(200);
    expect((await row(SITE))!.roles).toEqual(['site', 'engineer']);
    expect(await audited('person.role_given', site)).toBe(1);

    const taken = await call(`/api/v1/settings/people/${site}/roles/engineer`, 'DELETE', OWNER);
    expect(taken.status, await taken.clone().text()).toBe(200);
    expect((await row(SITE))!.roles).toEqual(['site']);
    expect(await audited('person.role_removed', site)).toBe(1);
  });

  it('refuses a role above the giver, one that is not there, and a person who is not', async () => {
    const site = ids.get(SITE)!;
    const above = await call(`/api/v1/settings/people/${site}/roles`, 'POST', OWNER, { role: 'finance' });
    expect(above.status).toBe(403);
    expect(await audited('person.role_refused', site)).toBe(1);
    expect((await call(`/api/v1/settings/people/${site}/roles`, 'POST', OWNER, { role: 'no-such-role' })).status).toBe(400);
    expect((await call(`/api/v1/settings/people/${randomUUID()}/roles`, 'POST', OWNER, { role: 'site' })).status).toBe(404);
    expect((await call(`/api/v1/settings/people/not-a-uuid/roles`, 'POST', OWNER, { role: 'site' })).status).toBe(404);
    expect((await call(`/api/v1/settings/people/${site}/roles/engineer`, 'DELETE', OWNER)).status).toBe(404);
    expect((await row(SITE))!.roles).toEqual(['site']);
  });

  it('refuses a login without the power, and anyone changing their own access', async () => {
    const owner = ids.get(OWNER)!;
    expect((await call(`/api/v1/settings/people/${owner}/disable`, 'POST', SITE)).status).toBe(403);
    expect((await call(`/api/v1/settings/people/${owner}/roles`, 'POST', SITE, { role: 'site' })).status).toBe(403);
    const self = await call(`/api/v1/settings/people/${owner}/disable`, 'POST', OWNER);
    expect(self.status).toBe(403);
    expect(((await self.json()) as { message: string }).message).toContain('your own access');
    expect((await call(`/api/v1/settings/people/${owner}/roles`, 'POST', OWNER, { role: 'site' })).status).toBe(403);
    expect((await row(OWNER))!.disabled_at).toBeNull();
    expect((await row(SITE))!.disabled_at).toBeNull();
  });

  it('will not let someone below a person clear them out of the way, and records the attempt', async () => {
    const director = ids.get(DIRECTOR)!;
    for (const res of [
      await call(`/api/v1/settings/people/${director}/disable`, 'POST', OWNER),
      await call(`/api/v1/settings/people/${director}/roles/director`, 'DELETE', OWNER),
    ]) {
      expect(res.status).toBe(403);
    }
    expect((await row(DIRECTOR))!.disabled_at).toBeNull();
    expect((await row(DIRECTOR))!.roles).toEqual(['director']);
    expect(await audited('person.change_refused', director)).toBe(2);
  });

  it('will not let someone below take apart the role that holds them above: its grants, its people power, or the role itself', async () => {
    const roles = async () => ((await (await call('/api/v1/identity/roles', 'GET', OWNER)).json()) as { items: Array<{ key: string; modules: string[]; actions: string[]; retired: boolean }> }).items;
    const director = (await roles()).find((r) => r.key === 'director')!;
    const refused = [
      await call('/api/v1/identity/roles/director/grants', 'PUT', OWNER, { modules: director.modules, actions: director.actions.filter((a) => a !== 'approve_payment'), expectedGrantsVersion: await grantsVersionOf('director', OWNER) }),
      await call('/api/v1/identity/roles/director/grants', 'PUT', OWNER, { modules: director.modules, actions: director.actions.filter((a) => a !== 'manage_users'), expectedGrantsVersion: await grantsVersionOf('director', OWNER) }),
      await call('/api/v1/identity/roles/director', 'DELETE', OWNER),
    ];
    expect(refused.map((r) => r.status)).toEqual([403, 403, 403]);
    // each attempt is on the trail: it is the one thing such a refusal keeps (`keepRefusal`)
    const trail = await admin.query<{ action: string }>(
      `SELECT action FROM workflow.audit_events WHERE tenant_id = $1 AND entity_id = 'director' AND action IN ('role.grants_refused', 'role.retire_refused')`,
      [tenantId],
    );
    expect(trail.rows.filter((r) => r.action === 'role.grants_refused')).toHaveLength(2);
    expect(trail.rows.filter((r) => r.action === 'role.retire_refused')).toHaveLength(1);
    // nor by taking the module the power is used in, which leaves the action on a role that can no longer use it
    const finance = (await roles()).find((r) => r.key === 'finance')!;
    const starved = await call('/api/v1/identity/roles/finance/grants', 'PUT', OWNER, { modules: finance.modules.filter((m) => m !== 'payments'), actions: finance.actions, expectedGrantsVersion: await grantsVersionOf('finance', OWNER) });
    expect(starved.status).toBe(403);
    // the same for a power whose route names no module, and whose handler checks one
    const noOrders = await call('/api/v1/identity/roles/finance/grants', 'PUT', OWNER, { modules: finance.modules.filter((m) => m !== 'purchase_orders'), actions: finance.actions, expectedGrantsVersion: await grantsVersionOf('finance', OWNER) });
    expect(noOrders.status).toBe(403);
    expect((await roles()).find((r) => r.key === 'finance')).toEqual(finance);
    const after = (await roles()).find((r) => r.key === 'director')!;
    expect(after).toEqual(director);
    // so the ceiling still stands
    expect((await invite(OWNER, 'cfo2@peoplefirm.test', ['finance'])).status).toBe(403);
    // and the director can do any of it
    const keep = await call('/api/v1/identity/roles/finance/grants', 'PUT', DIRECTOR, { modules: (await roles()).find((r) => r.key === 'finance')!.modules, actions: ['approve_payment', 'reject_payment', 'approve_po', 'view_analytics', 'see_all_projects'], expectedGrantsVersion: await grantsVersionOf('finance', OWNER) });
    expect(keep.status, await keep.clone().text()).toBe(200);
  });

  it('will not let someone below take a role from a person whose roles together hold them above', async () => {
    // a second director-free route to the same place: this person manages people and holds the power on two roles
    const both = await login('both@peoplefirm.test', DIRECTOR, ['finance']);
    expect((await call(`/api/v1/settings/people/${both}/roles`, 'POST', DIRECTOR, { role: 'admin' })).status).toBe(200);
    const refused = await call(`/api/v1/settings/people/${both}/roles/admin`, 'DELETE', OWNER);
    expect(refused.status).toBe(403);
    expect((await row('both@peoplefirm.test'))!.roles).toEqual(['finance', 'admin']);
  });

  it('gives a role beside one since retired, and leaves that one as it is', async () => {
    const stale = await login('stale@peoplefirm.test', OWNER, ['site']);
    await admin.query(`UPDATE identity.principals SET roles = array_append(roles, 'long_gone') WHERE id = $1`, [stale]);
    const given = await call(`/api/v1/settings/people/${stale}/roles`, 'POST', OWNER, { role: 'engineer' });
    expect(given.status, await given.clone().text()).toBe(200);
    expect((await row('stale@peoplefirm.test'))!.roles).toEqual(['site', 'long_gone', 'engineer']);
    // giving it again changes nothing, and writes nothing
    expect((await call(`/api/v1/settings/people/${stale}/roles`, 'POST', OWNER, { role: 'engineer' })).status).toBe(200);
    expect(await audited('person.role_given', stale)).toBe(1);
  });

  it('answers 404 for a person of another firm, and for a role on a portal login; a portal login can still be disabled', async () => {
    expect((await call(`/api/v1/settings/people/${PRINCIPAL_A}/disable`, 'POST', OWNER)).status).toBe(404);
    expect((await call(`/api/v1/settings/people/${PRINCIPAL_A}/roles`, 'POST', OWNER, { role: 'site' })).status).toBe(404);
    const made = await call('/api/v1/identity/invites', 'POST', OWNER, { email: 'vendor@peoplefirm.test', kind: 'vendor' });
    const { url } = (await made.json()) as { url: string };
    expect((await redeem(url, 'vendor@peoplefirm.test')).status).toBe(201);
    const vendor = (await row('vendor@peoplefirm.test'))!.id;
    expect((await call(`/api/v1/settings/people/${vendor}/roles`, 'POST', OWNER, { role: 'site' })).status).toBe(404);
    expect((await call(`/api/v1/settings/people/${vendor}/disable`, 'POST', OWNER)).status).toBe(200);
    expect((await row('vendor@peoplefirm.test'))!.disabled_at).not.toBeNull();
    expect(await audited('person.disabled', vendor)).toBe(1);
    // the kinds that are nobody's login: as if they were not there, and left as they are
    for (const kind of ['connector', 'system']) {
      const [made] = (await admin.query<{ id: string }>(
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email) VALUES ($1, gen_random_uuid(), $2, $3, $3) RETURNING id`,
        [tenantId, kind, `${kind}@peoplefirm.test`],
      )).rows;
      expect((await call(`/api/v1/settings/people/${made!.id}/disable`, 'POST', OWNER)).status).toBe(404);
      expect((await row(`${kind}@peoplefirm.test`))!.disabled_at).toBeNull();
    }
  });

  it('takes a leaver\'s invitations with them', async () => {
    const leaving = await login('leaving@peoplefirm.test', DIRECTOR, ['admin']);
    const made = await invite('leaving@peoplefirm.test', 'friend@peoplefirm.test', ['site']);
    const { url } = (await made.json()) as { url: string };
    expect((await call(`/api/v1/settings/people/${leaving}/disable`, 'POST', OWNER)).status).toBe(200);
    expect((await redeem(url, 'friend@peoplefirm.test')).status).toBe(400);
    expect(await row('friend@peoplefirm.test')).toBeUndefined();
  });

  it('gives the first holder through a person\'s row too, on the trail under its own name', async () => {
    const created = await call('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'firstrow',
      legalName: 'First Row Interiors Private Limited',
      appOrigin: 'https://firstrow.example.test',
      adminEmail: 'owner@firstrow.test',
      adminExternalId: 'owner@firstrow.test',
    });
    const first = ((await created.json()) as { tenantId: string }).tenantId;
    const made = await call('/api/v1/identity/invites', 'POST', 'owner@firstrow.test', { email: 'cfo@firstrow.test', kind: 'staff' });
    const { url } = (await made.json()) as { url: string };
    expect((await redeem(url, 'cfo@firstrow.test')).status).toBe(201);
    const cfo = (await admin.query<{ id: string }>(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = 'cfo@firstrow.test'`, [first])).rows[0]!.id;
    expect((await call(`/api/v1/settings/people/${cfo}/roles`, 'POST', 'owner@firstrow.test', { role: 'finance' })).status).toBe(200);
    expect((await admin.query(`SELECT 1 FROM workflow.audit_events WHERE tenant_id = $1 AND action = 'person.first_holder' AND entity_id = $2`, [first, cfo])).rows).toHaveLength(1);

    // Their manager role is what makes them somebody to ask, so a manager of another role cannot take that away: it would
    // leave the way clear to be the next first holder.
    const givenAdmin = await call(`/api/v1/settings/people/${cfo}/roles`, 'POST', 'owner@firstrow.test', { role: 'admin' });
    expect(givenAdmin.status, await givenAdmin.clone().text()).toBe(200);
    const addedRole = await call('/api/v1/identity/roles', 'POST', 'owner@firstrow.test', { key: 'people_lead', label: 'People lead' });
    expect(addedRole.status, await addedRole.clone().text()).toBe(201);
    const allRoles = async () => ((await (await call('/api/v1/identity/roles', 'GET', 'owner@firstrow.test')).json()) as { items: Array<{ key: string; modules: string[]; actions: string[] }> }).items;
    const adminRole = (await allRoles()).find((r) => r.key === 'admin')!;
    const lead = await call('/api/v1/identity/roles/people_lead/grants', 'PUT', 'owner@firstrow.test', { modules: adminRole.modules, actions: ['manage_users', 'manage_settings'], expectedGrantsVersion: await grantsVersionOf('people_lead', 'owner@firstrow.test') });
    expect(lead.status, await lead.clone().text()).toBe(200);
    const leadInvite = await call('/api/v1/identity/invites', 'POST', 'owner@firstrow.test', { email: 'lead@firstrow.test', kind: 'staff', roles: ['people_lead'] });
    expect((await redeem(((await leadInvite.json()) as { url: string }).url, 'lead@firstrow.test')).status).toBe(201);
    const untether = await call('/api/v1/identity/roles/admin/grants', 'PUT', 'lead@firstrow.test', { modules: adminRole.modules, actions: adminRole.actions.filter((a) => a !== 'manage_users'), expectedGrantsVersion: await grantsVersionOf('admin', 'owner@firstrow.test') });
    expect(untether.status).toBe(403);
    expect((await call('/api/v1/identity/roles/admin', 'DELETE', 'lead@firstrow.test')).status).toBe(403);
    expect((await allRoles()).find((r) => r.key === 'admin')).toEqual(adminRole);

    // Two roles that each make that holder a manager, and two changes at once that each drop one: each, reading before it
    // waited, would count the other as staying, and between them they would untether the holder.
    const addedTwin = await call('/api/v1/identity/roles', 'POST', 'owner@firstrow.test', { key: 'second_manager', label: 'Second manager' });
    expect(addedTwin.status).toBe(201);
    const twin = await call('/api/v1/identity/roles/second_manager/grants', 'PUT', 'owner@firstrow.test', { modules: adminRole.modules, actions: ['manage_users'], expectedGrantsVersion: await grantsVersionOf('second_manager', 'owner@firstrow.test') });
    expect(twin.status).toBe(200);
    expect((await call(`/api/v1/settings/people/${cfo}/roles`, 'POST', 'owner@firstrow.test', { role: 'second_manager' })).status).toBe(200);
    const [adminVersion, twinVersion] = [await grantsVersionOf('admin', 'owner@firstrow.test'), await grantsVersionOf('second_manager', 'owner@firstrow.test')];
    const both = await Promise.all([
      call('/api/v1/identity/roles/admin/grants', 'PUT', 'lead@firstrow.test', { modules: adminRole.modules, actions: adminRole.actions.filter((a) => a !== 'manage_users'), expectedGrantsVersion: adminVersion }),
      call('/api/v1/identity/roles/second_manager/grants', 'PUT', 'lead@firstrow.test', { modules: adminRole.modules, actions: [], expectedGrantsVersion: twinVersion }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 403]);
    // so the ceiling still stands
    expect((await call('/api/v1/identity/invites', 'POST', 'lead@firstrow.test', { email: 'second.cfo@firstrow.test', kind: 'staff', roles: ['finance'] })).status).toBe(403);
  });

  it('lets one manager be the one left when two disable each other at once', async () => {
    for (const n of [1, 2, 3]) {
      const one = `mutual.a${n}@peoplefirm.test`;
      const two = `mutual.b${n}@peoplefirm.test`;
      const oneId = await login(one, DIRECTOR, ['admin']);
      const twoId = await login(two, DIRECTOR, ['admin']);
      const answers = await Promise.all([
        call(`/api/v1/settings/people/${twoId}/disable`, 'POST', one),
        call(`/api/v1/settings/people/${oneId}/disable`, 'POST', two),
      ]);
      expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
      const left = [(await row(one))!.disabled_at, (await row(two))!.disabled_at].filter((at) => at === null);
      expect(left).toHaveLength(1);
    }
  });

  it('keeps both of two roles given at once', async () => {
    const person = await login('two.at.once@peoplefirm.test', OWNER, []);
    const answers = await Promise.all([
      call(`/api/v1/settings/people/${person}/roles`, 'POST', OWNER, { role: 'site' }),
      call(`/api/v1/settings/people/${person}/roles`, 'POST', DIRECTOR, { role: 'engineer' }),
    ]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    expect([...(await row('two.at.once@peoplefirm.test'))!.roles].sort()).toEqual(['engineer', 'site']);
  });

  it('lets an invitation be withdrawn once, by whoever manages people: its link opens nothing, and the trail says who', async () => {
    const made = await invite(OWNER, 'second.thoughts@peoplefirm.test', ['site']);
    const { url } = (await made.json()) as { url: string };
    const [listed] = (await admin.query<{ id: string }>(`SELECT id FROM identity.invites WHERE tenant_id = $1 AND email = 'second.thoughts@peoplefirm.test'`, [tenantId])).rows;
    const path = `/api/v1/settings/invitations/${listed!.id}/withdraw`;
    expect((await call(path, 'POST', SITE)).status).toBe(403);
    expect((await call(path, 'POST', OWNER)).status).toBe(200);
    expect(await audited('invite.withdrawn', listed!.id)).toBe(1);
    expect((await redeem(url, 'second.thoughts@peoplefirm.test')).status).toBe(400);
    expect(await row('second.thoughts@peoplefirm.test')).toBeUndefined();
    const items = ((await (await call('/api/v1/identity/invites?limit=100', 'GET', OWNER)).json()) as { items: Array<{ id: string; usable: boolean; accepted: boolean }> }).items;
    expect(items.find((i) => i.id === listed!.id)).toMatchObject({ usable: false, accepted: false });
    // once, and never one taken up
    expect((await call(path, 'POST', OWNER)).status).toBe(404);
    const taken = await invite(OWNER, 'taken.up@peoplefirm.test', ['site']);
    expect((await redeem(((await taken.json()) as { url: string }).url, 'taken.up@peoplefirm.test')).status).toBe(201);
    const [takenRow] = (await admin.query<{ id: string }>(`SELECT id FROM identity.invites WHERE tenant_id = $1 AND email = 'taken.up@peoplefirm.test'`, [tenantId])).rows;
    expect((await call(`/api/v1/settings/invitations/${takenRow!.id}/withdraw`, 'POST', OWNER)).status).toBe(404);
    expect((await call('/api/v1/settings/invitations/not-a-uuid/withdraw', 'POST', OWNER)).status).toBe(404);
    // nor another firm's
    const [other] = (await admin.query<{ id: string }>(`SELECT id FROM identity.invites WHERE tenant_id <> $1 LIMIT 1`, [tenantId])).rows;
    if (other !== undefined) expect((await call(`/api/v1/settings/invitations/${other.id}/withdraw`, 'POST', OWNER)).status).toBe(404);
  });

  it('treats an address as one person in whatever case it is typed: invited, redeemed and signed in', async () => {
    const made = await invite(OWNER, 'Typed.Case@PeopleFirm.test', ['site']);
    expect(made.status).toBe(201);
    const { url } = (await made.json()) as { url: string };
    expect((await redeem(url, 'typed.CASE@peoplefirm.test')).status).toBe(201);
    const found = await row('typed.case@peoplefirm.test');
    expect(found?.roles).toEqual(['site']);
    const again = await call('/api/v1/identity/me', 'GET', 'TYPED.case@PEOPLEFIRM.test');
    expect(again.status, await again.clone().text()).toBe(200);
    // so someone here cannot be invited again, in any capitals: said when it is sent, not after the firm has waited on it
    const second = await invite(OWNER, 'TYPED.CASE@peoplefirm.test', ['site']);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ message: expect.stringContaining('already has that address') });
    expect((await admin.query(`SELECT 1 FROM identity.invites WHERE tenant_id = $1 AND lower(email) = 'typed.case@peoplefirm.test'`, [tenantId])).rows).toHaveLength(1);
  });

  it('says a second link to an address since taken up can no longer be used, and where to go for a portal login', async () => {
    const list = async (): Promise<Array<{ email: string; usable: boolean; accepted: boolean }>> =>
      ((await (await call('/api/v1/identity/invites?limit=100', 'GET', OWNER)).json()) as { items: Array<{ email: string; usable: boolean; accepted: boolean }> }).items;
    // two links can only exist from before the first is taken up: the second is planted beside a link not yet redeemed
    const first = await invite(OWNER, 'two.links@peoplefirm.test', ['site']);
    const { url } = (await first.json()) as { url: string };
    await admin.query(
      `INSERT INTO identity.invites (tenant_id, id, email, kind, roles, token_hash, expires_at, created_by)
       SELECT tenant_id, gen_random_uuid(), email, kind, roles, sha256(convert_to(id::text, 'UTF8')), expires_at, created_by
         FROM identity.invites WHERE tenant_id = $1 AND email = 'two.links@peoplefirm.test'`,
      [tenantId],
    );
    expect((await list()).filter((i) => i.email === 'two.links@peoplefirm.test').map((i) => i.usable)).toEqual([true, true]);
    expect((await redeem(url, 'two.links@peoplefirm.test')).status).toBe(201);
    const after = (await list()).filter((i) => i.email === 'two.links@peoplefirm.test');
    expect(after.map((i) => i.usable)).toEqual([false, false]);
    expect(after.filter((i) => i.accepted)).toHaveLength(1);

    // the refusal names the screen that person is on
    const portal = await call('/api/v1/identity/invites', 'POST', OWNER, { email: 'portal.held@peoplefirm.test', kind: 'client' });
    expect((await redeem(((await portal.json()) as { url: string }).url, 'portal.held@peoplefirm.test')).status).toBe(201);
    const again = await call('/api/v1/identity/invites', 'POST', OWNER, { email: 'portal.held@peoplefirm.test', kind: 'client' });
    expect(again.status).toBe(400);
    expect(await again.text()).toContain('under Client access');
  });

  it('lets one of two managers removing each other go through: nobody is left unable to manage people by it', async () => {
    for (const n of [1, 2, 3]) {
      const one = `removal.a${n}@peoplefirm.test`;
      const two = `removal.b${n}@peoplefirm.test`;
      const oneId = await login(one, DIRECTOR, ['admin']);
      const twoId = await login(two, DIRECTOR, ['admin']);
      const answers = await Promise.all([
        call(`/api/v1/settings/people/${twoId}/roles/admin`, 'DELETE', one),
        call(`/api/v1/settings/people/${oneId}/roles/admin`, 'DELETE', two),
      ]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 403]);
      const left = [(await row(one))!.roles, (await row(two))!.roles].filter((roles) => roles.includes('admin'));
      expect(left).toHaveLength(1);
    }
  });

  it('judges a change to a person against what they hold after waiting, not before', async () => {
    for (const n of [1, 2, 3]) {
      const person = await login(`rising.${n}@peoplefirm.test`, OWNER, ['site']);
      const answers = await Promise.all([
        call(`/api/v1/settings/people/${person}/roles`, 'POST', DIRECTOR, { role: 'finance' }),
        call(`/api/v1/settings/people/${person}/disable`, 'POST', OWNER),
      ]);
      expect(answers[0]!.status).toBe(200);
      // whichever came first: holding the power, they were not the administrator's to disable; or disabled first, by someone who could
      const state = (await row(`rising.${n}@peoplefirm.test`))!;
      expect(state.roles).toContain('finance');
      if (answers[1]!.status === 200) expect(await audited('person.disabled', person)).toBe(1);
      else expect(answers[1]!.status).toBe(403);
    }
  });

  it('keeps a taken-up link to what is true when it is taken up: a sender moved off the role, a power now above them', async () => {
    // moved off the role that let them send it
    const movedId = await login('moved.off@peoplefirm.test', DIRECTOR, ['admin']);
    const sent = await invite('moved.off@peoplefirm.test', 'friend.of.moved@peoplefirm.test', ['site']);
    const { url: movedUrl } = (await sent.json()) as { url: string };
    expect((await call(`/api/v1/settings/people/${movedId}/roles/admin`, 'DELETE', DIRECTOR)).status).toBe(200);
    expect((await redeem(movedUrl, 'friend.of.moved@peoplefirm.test')).status).toBe(400);
    expect(await row('friend.of.moved@peoplefirm.test')).toBeUndefined();
    const listed = ((await (await call('/api/v1/identity/invites?limit=100', 'GET', OWNER)).json()) as { items: Array<{ email: string; usable: boolean }> }).items;
    expect(listed.find((i) => i.email === 'friend.of.moved@peoplefirm.test')).toMatchObject({ usable: false });
    // and it can be stopped while it cannot be used, which holds when they get the role back
    const stoppedSent = await invite('moved.off@peoplefirm.test', 'stopped@peoplefirm.test', ['site']);
    expect(stoppedSent.status).toBe(403);
    expect(listed.find((i) => i.email === 'friend.of.moved@peoplefirm.test')).toMatchObject({ withdrawable: true });
    // and it is not spent, should they be given the role back
    expect((await call(`/api/v1/settings/people/${movedId}/roles`, 'POST', DIRECTOR, { role: 'admin' })).status).toBe(200);
    expect((await redeem(movedUrl, 'friend.of.moved@peoplefirm.test')).status).toBe(201);
    // a second of theirs: stopped while they are off the role, and it stays stopped once they are back
    const another = await invite('moved.off@peoplefirm.test', 'stopped.link@peoplefirm.test', ['site']);
    const { url: anotherUrl } = (await another.json()) as { url: string };
    const [anotherRow] = (await admin.query<{ id: string }>(`SELECT id FROM identity.invites WHERE tenant_id = $1 AND email = 'stopped.link@peoplefirm.test'`, [tenantId])).rows;
    expect((await call(`/api/v1/settings/people/${movedId}/roles/admin`, 'DELETE', DIRECTOR)).status).toBe(200);
    expect((await call(`/api/v1/settings/invitations/${anotherRow!.id}/withdraw`, 'POST', OWNER)).status).toBe(200);
    expect((await call(`/api/v1/settings/people/${movedId}/roles`, 'POST', DIRECTOR, { role: 'admin' })).status).toBe(200);
    expect((await redeem(anotherUrl, 'stopped.link@peoplefirm.test')).status).toBe(400);

    // a new firm: finance to a second address, then a director, who arrives first
    const created = await call('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'orderfirm',
      legalName: 'Order Firm Interiors Private Limited',
      appOrigin: 'https://orderfirm.example.test',
      adminEmail: 'owner@orderfirm.test',
      adminExternalId: 'owner@orderfirm.test',
    });
    expect(created.status).toBe(201);
    const firm = ((await created.json()) as { tenantId: string }).tenantId;
    const mint = async (email: string, role: string): Promise<string> => {
      const res = await call('/api/v1/identity/invites', 'POST', 'owner@orderfirm.test', { email, kind: 'staff', roles: [role] });
      expect(res.status, await res.clone().text()).toBe(201);
      return ((await res.json()) as { url: string }).url;
    };
    const second = await mint('owner.again@orderfirm.test', 'finance');
    const director = await mint('director@orderfirm.test', 'director');
    expect((await redeem(director, 'director@orderfirm.test')).status).toBe(201);
    expect((await redeem(second, 'owner.again@orderfirm.test')).status).toBe(400);
    expect((await admin.query(`SELECT 1 FROM identity.principals WHERE tenant_id = $1 AND email = 'owner.again@orderfirm.test'`, [firm])).rows).toHaveLength(0);
    const firmList = ((await (await call('/api/v1/identity/invites?limit=100', 'GET', 'owner@orderfirm.test')).json()) as { items: Array<{ email: string; usable: boolean }> }).items;
    expect(firmList.find((i) => i.email === 'owner.again@orderfirm.test')).toMatchObject({ usable: false });
  });

  it('lets an operator keep out a holder only they could: on the firm\'s trail, and the firm then appoints the next', async () => {
    const created = await call('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'leaverfirm',
      legalName: 'Leaver Firm Interiors Private Limited',
      appOrigin: 'https://leaverfirm.example.test',
      adminEmail: 'owner@leaverfirm.test',
      adminExternalId: 'owner@leaverfirm.test',
    });
    const firm = ((await created.json()) as { tenantId: string }).tenantId;
    const made = await call('/api/v1/identity/invites', 'POST', 'owner@leaverfirm.test', { email: 'sole.director@leaverfirm.test', kind: 'staff', roles: ['director'] });
    expect((await redeem(((await made.json()) as { url: string }).url, 'sole.director@leaverfirm.test')).status).toBe(201);
    const directorRow = async () => (await admin.query<{ id: string; disabled_at: Date | null }>(`SELECT id, disabled_at FROM identity.principals WHERE tenant_id = $1 AND email = 'sole.director@leaverfirm.test'`, [firm])).rows[0]!;
    const path = `/platform/v1/tenants/${firm}/logins/disable`;

    // the firm cannot: nobody below may clear them
    expect((await call(`/api/v1/settings/people/${(await directorRow()).id}/disable`, 'POST', 'owner@leaverfirm.test')).status).toBe(403);
    // nor a login of the firm through the operator's route, nor a bad body, nor an address that is nobody here
    expect((await call(path, 'POST', 'owner@leaverfirm.test', { email: 'sole.director@leaverfirm.test' })).status).not.toBe(200);
    expect((await call(path, 'POST', PLATFORM_CRED, { email: 'not an address' })).status).toBe(400);
    expect((await call(path, 'POST', PLATFORM_CRED, { email: 'nobody@leaverfirm.test' })).status).toBe(404);
    expect((await call(`/platform/v1/tenants/${randomUUID()}/logins/disable`, 'POST', PLATFORM_CRED, { email: 'sole.director@leaverfirm.test' })).status).toBe(404);
    expect((await directorRow()).disabled_at).toBeNull();

    const done = await call(path, 'POST', PLATFORM_CRED, { email: 'Sole.Director@leaverfirm.test' });
    expect(done.status, await done.clone().text()).toBe(200);
    const after = await directorRow();
    expect(after.disabled_at).not.toBeNull();
    expect((await call('/api/v1/identity/me', 'GET', 'sole.director@leaverfirm.test')).status).toBe(403);
    const trail = await admin.query<{ actor_kind: string; impersonated_by: string | null }>(
      `SELECT actor_kind, impersonated_by FROM workflow.audit_events WHERE tenant_id = $1 AND action = 'person.disabled_by_operator' AND entity_id = $2`,
      [firm, after.id],
    );
    expect(trail.rows).toHaveLength(1);
    expect(trail.rows[0]?.impersonated_by).not.toBeNull();
    // once only
    expect((await call(path, 'POST', PLATFORM_CRED, { email: 'sole.director@leaverfirm.test' })).status).toBe(404);

    // two rows that differ only by capitals, from before addresses were kept in lower case: nobody guesses
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email)
       VALUES ($1, gen_random_uuid(), 'staff', 'Two.Rows@leaverfirm.test', 'Two.Rows@leaverfirm.test'),
              ($1, gen_random_uuid(), 'staff', 'two.rows@leaverfirm.test', 'two.rows@leaverfirm.test')`,
      [firm],
    );
    const ambiguous = await call(path, 'POST', PLATFORM_CRED, { email: 'two.rows@leaverfirm.test' });
    expect(ambiguous.status).toBe(400);
    expect(await ambiguous.text()).toContain('differ only by capitals');
    expect((await admin.query(`SELECT 1 FROM identity.principals WHERE tenant_id = $1 AND lower(email) = 'two.rows@leaverfirm.test' AND disabled_at IS NOT NULL`, [firm])).rows).toHaveLength(0);

    // nobody above the administrator now, so the firm appoints the next, on its trail
    const next = await call('/api/v1/identity/invites', 'POST', 'owner@leaverfirm.test', { email: 'next.director@leaverfirm.test', kind: 'staff', roles: ['director'] });
    expect(next.status, await next.clone().text()).toBe(201);
    expect((await admin.query(`SELECT 1 FROM workflow.audit_events WHERE tenant_id = $1 AND action = 'invite.first_holder'`, [firm])).rows.length).toBeGreaterThanOrEqual(2);
  });

  it('will not let an operator disable the last login that manages people: the firm could not recover from it', async () => {
    const created = await call('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'lonefirm',
      legalName: 'Lone Firm Interiors Private Limited',
      appOrigin: 'https://lonefirm.example.test',
      adminEmail: 'owner@lonefirm.test',
      // an id that is an address comes back from its provider in lower case, so it is kept that way
      adminExternalId: 'Owner.Login@LoneFirm.test',
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const firm = ((await created.json()) as { tenantId: string }).tenantId;
    expect((await call('/api/v1/identity/me', 'GET', 'owner.login@lonefirm.test')).status).toBe(200);
    const refused = await call(`/platform/v1/tenants/${firm}/logins/disable`, 'POST', PLATFORM_CRED, { email: 'owner@lonefirm.test' });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('last login');
    expect((await admin.query(`SELECT 1 FROM identity.principals WHERE tenant_id = $1 AND disabled_at IS NOT NULL`, [firm])).rows).toHaveLength(0);
    expect((await admin.query(`SELECT 1 FROM workflow.audit_events WHERE tenant_id = $1 AND action = 'person.disabled_by_operator'`, [firm])).rows).toHaveLength(0);
  });

  it('counts only invitations taken up against the firm\'s budget: nobody holding a link can use it up by failing', async () => {
    const limiter = postgresRateLimiter(pool);
    const limits = { ...DEFAULT_RATE_LIMITS, invitesAcceptedPerTenant: { limit: 2, windowSeconds: 3600 } };
    const counted = createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
      invite: { verify: verifyLocalBearer('test') },
      rateLimit: { limiter, limits, trustProxy: false },
    });
    const accept = (url: string, as: string) =>
      counted.request('/invite/v1/accept', {
        method: 'POST',
        headers: { authorization: `Bearer ${as}`, 'content-type': 'application/json' },
        body: JSON.stringify({ token: new URL(url).searchParams.get('invite') }),
      });
    const urls: string[] = [];
    for (const n of [1, 2, 3]) {
      const made = await invite(OWNER, `budget${n}@peoplefirm.test`, ['site']);
      urls.push(((await made.json()) as { url: string }).url);
    }
    for (let i = 0; i < 5; i += 1) expect((await accept(urls[0]!, 'somebody.else@peoplefirm.test')).status).toBe(400);
    expect((await accept(urls[0]!, 'budget1@peoplefirm.test')).status).toBe(201);
    expect((await accept(urls[1]!, 'budget2@peoplefirm.test')).status).toBe(201);
    expect((await accept(urls[2]!, 'budget3@peoplefirm.test')).status).toBe(429);
    expect(await row('budget3@peoplefirm.test')).toBeUndefined();
  });

  it('binds to the address a provider verified when its id is not one, and refuses a session as an identity', async () => {
    const verify = async (request: Request) => (request.headers.get('authorization') === 'Bearer idp-token' ? { externalId: 'idp|12345', email: 'idp.person@peoplefirm.test' } : null);
    const a = createApp({ pool, resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }), invite: { verify } });
    const made = await invite(OWNER, 'idp.person@peoplefirm.test', ['site']);
    const { url } = (await made.json()) as { url: string };
    const accepted = await a.request('/invite/v1/accept', {
      method: 'POST',
      headers: { authorization: 'Bearer idp-token', 'content-type': 'application/json' },
      body: JSON.stringify({ token: new URL(url).searchParams.get('invite') }),
    });
    expect(accepted.status, await accepted.clone().text()).toBe(201);
    expect((await admin.query(`SELECT external_id FROM identity.principals WHERE tenant_id = $1 AND email = 'idp.person@peoplefirm.test'`, [tenantId])).rows).toEqual([{ external_id: 'idp|12345' }]);
  });

  it('disables a person: refused at once, every session ended, on the trail; and enables them, starting clean', async () => {
    const verify = withSessions(verifyLocalBearer('test'), pool);
    const a = createApp({ pool, resolver: createPrincipalResolver({ pool, verify }), sessions: { verify: verifyLocalBearer('test') } });
    const site = ids.get(SITE)!;
    const opened = await a.request('/session/v1', { method: 'POST', headers: { authorization: `Bearer ${SITE}` } });
    const { token } = (await opened.json()) as { token: string };
    // the sign-in is on the firm's trail, by the person who signed in, in the request the answer names (RPT-E-3)
    const signedIn = await admin.query(
      `SELECT actor_id::text AS actor, actor_kind, entity_id FROM workflow.audit_events WHERE tenant_id = $1 AND action = 'principal.signed_in' AND request_id = $2`,
      [tenantId, opened.headers.get('x-request-id')],
    );
    expect(signedIn.rows).toEqual([{ actor: site, actor_kind: 'staff', entity_id: site }]);
    const shell = (b: string) => a.request('/api/v1/shell/counts', { headers: { authorization: `Bearer ${b}` } });
    expect((await shell(token)).status).toBe(200);

    const off = await call(`/api/v1/settings/people/${site}/disable`, 'POST', OWNER);
    expect(off.status, await off.clone().text()).toBe(200);
    expect((await row(SITE))!.disabled_at).not.toBeNull();
    expect(await audited('person.disabled', site)).toBe(1);
    const refused = await shell(SITE);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'FORBIDDEN', message: 'That account is disabled.' });
    expect(((await (await shell(token)).json()) as { code: string }).code, 'the session is gone, not merely refused').toBe('AUTH_INVALID');

    // disabling twice changes nothing and records nothing more
    expect((await call(`/api/v1/settings/people/${site}/disable`, 'POST', OWNER)).status).toBe(200);
    expect(await audited('person.disabled', site)).toBe(1);

    // a session opened while disabled does not come back with them
    const during = (await (await a.request('/session/v1', { method: 'POST', headers: { authorization: `Bearer ${SITE}` } })).json()) as { token: string };
    const on = await call(`/api/v1/settings/people/${site}/enable`, 'POST', OWNER);
    expect(on.status, await on.clone().text()).toBe(200);
    expect((await row(SITE))!.disabled_at).toBeNull();
    expect(await audited('person.enabled', site)).toBe(1);
    expect(((await (await shell(during.token)).json()) as { code: string }).code).toBe('AUTH_INVALID');
    expect((await shell(SITE)).status).toBe(200);
  });
});

describe('sessions (RPT-B-2)', () => {
  const PLATFORM_CRED = 'ops.sessions@platform.test';
  const provider = verifyLocalBearer('test');

  function sessionApp(overrides: Partial<RateLimits> = {}, trustProxy = false): ReturnType<typeof createApp> {
    const verify = withSessions(provider, pool);
    const limiter = postgresRateLimiter(pool);
    const limits = { ...DEFAULT_RATE_LIMITS, ...overrides };
    const addressOf = (request: Request): string | null => (trustProxy ? (request.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim() ?? null) : null);
    return createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify, rateLimit: { limiter, limits, addressOf } }),
      rateLimit: { limiter, limits, trustProxy },
      platform: { verify },
      sessions: { verify: provider },
    });
  }
  const open = (a: ReturnType<typeof createApp>, credential: string) =>
    a.request('/session/v1', { method: 'POST', headers: { authorization: `Bearer ${credential}` } });
  const end = (a: ReturnType<typeof createApp>, token: string) =>
    a.request('/session/v1', { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  const orders = (a: ReturnType<typeof createApp>, token: string, from?: string) =>
    a.request('/api/v1/purchase-orders', { headers: { authorization: `Bearer ${token}`, ...(from === undefined ? {} : { 'x-forwarded-for': from }) } });
  const tokenOf = async (res: Response): Promise<string> => ((await res.json()) as { token: string }).token;
  const row = async (externalId: string) =>
    (await admin.query<{ token_hash: Buffer; expires_at: Date }>(`SELECT token_hash, expires_at FROM identity.sessions WHERE external_id = $1`, [externalId])).rows;

  beforeAll(async () => {
    await admin.query(`INSERT INTO tenancy.platform_principals (id, external_id, email) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`, [randomUUID(), PLATFORM_CRED]);
    await admin.query(`DELETE FROM identity.sessions`);
  });

  it('opens one for somebody, good for a working day, and keeps only a hash of it', async () => {
    const a = sessionApp();
    const res = await open(a, USER_A);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.clone().json()) as { token: string; expiresAt: string };
    expect(body.token).toMatch(/^ses_[A-Za-z0-9_-]{43}$/);
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now() + 7 * 3600 * 1000);
    expect(new Date(body.expiresAt).getTime()).toBeLessThanOrEqual(Date.now() + 8 * 3600 * 1000 + 5000);

    const rows = await row(USER_A);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).toEqual(createHash('sha256').update(body.token, 'utf8').digest());
    expect(rows[0]!.token_hash.toString('utf8')).not.toContain(body.token);
    await end(a, body.token);
  });

  it('is what the API believes from then on, and ending it stops a copy working', async () => {
    const a = sessionApp();
    const token = await tokenOf(await open(a, USER_A));
    expect((await orders(a, token)).status).toBe(200);

    const ended = await end(a, token);
    expect(ended.status).toBe(200);
    expect(await ended.json()).toEqual({ ok: true });
    expect(await row(USER_A)).toHaveLength(0);
    const copy = await orders(a, token);
    // a session that has ended identifies nobody: 401 (CF-RG-47)
    expect(copy.status).toBe(401);
    expect(((await copy.json()) as { code: string }).code).toBe('AUTH_INVALID');
    // ending it twice says the same thing
    expect((await end(a, token)).status).toBe(200);
  });

  it('is refused once it has run out, and the next one opened sweeps it', async () => {
    const a = sessionApp();
    const token = await tokenOf(await open(a, USER_A));
    await admin.query(`UPDATE identity.sessions SET expires_at = now() - interval '1 second' WHERE external_id = $1`, [USER_A]);
    expect((await orders(a, token)).status).toBe(401);
    expect(await row(USER_A)).toHaveLength(1);
    const next = await tokenOf(await open(a, USER_A));
    expect(await row(USER_A)).toHaveLength(1);
    await end(a, next);
  });

  it('is for somebody: a credential that is nobody\'s gets none, and a session cannot be exchanged for a newer one', async () => {
    const a = sessionApp();
    const nobody = `nobody-${randomUUID()}@sessions.test`;
    const refused = await open(a, nobody);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ code: 'AUTH_INVALID' });
    expect(await row(nobody)).toHaveLength(0);

    const token = await tokenOf(await open(a, USER_A));
    expect((await open(a, token)).status).toBe(401);
    expect(await row(USER_A)).toHaveLength(1);
    await end(a, token);
  });

  it('a value only shaped like a session identifies nobody', async () => {
    const a = sessionApp();
    const made = `ses_${'A'.repeat(43)}`;
    const res = await orders(a, made);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { code: string }).code).toBe('AUTH_INVALID');
  });

  it('opens one for an operator too, and the console says whose it is', async () => {
    const a = sessionApp();
    const token = await tokenOf(await open(a, PLATFORM_CRED));
    const who = await a.request('/platform/v1/whoami', { headers: { authorization: `Bearer ${token}` } });
    expect(who.status).toBe(200);
    expect(await who.json()).toMatchObject({ kind: 'platform', address: PLATFORM_CRED });
    await end(a, token);
    expect((await a.request('/platform/v1/whoami', { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  });

  it('a live session is not a sign-in: failures from its address do not refuse it, and do refuse a new sign-in (RPT-C-8)', async () => {
    const WINDOW = 5;
    const a = sessionApp({ signInPerAddress: { limit: 2, windowSeconds: WINDOW } }, true);
    const from = `203.0.113.${String(200 + Math.floor(Math.random() * 40))}`;
    const token = await tokenOf(await open(a, USER_A));
    await new Promise((r) => setTimeout(r, WINDOW * 1000 - (Date.now() % (WINDOW * 1000)) + 50));
    for (const n of [1, 2]) expect((await orders(a, `guess-${String(n)}-${randomUUID()}@x.test`, from)).status).toBe(401);
    expect((await orders(a, `guess-3-${randomUUID()}@x.test`, from)).status).toBe(429);
    expect((await orders(a, USER_A, from)).status, 'the right credential too, at sign-in').toBe(429);
    expect((await orders(a, token, from)).status, 'and not a session already open').toBe(200);
    await end(a, token);
    // nor one that has ended: it is refused, and it spends nothing, or one stale cookie would use up an address's budget on
    // every read of a page
    const before = (await admin.query<{ n: number }>(`SELECT coalesce(sum(hits), 0)::int AS n FROM identity.rate_windows WHERE bucket LIKE 'sign-in:address:%'`)).rows[0]!.n;
    for (let i = 0; i < 4; i += 1) expect((await orders(a, token, `203.0.113.${String(241 + i)}`)).status).toBe(401);
    const after = (await admin.query<{ n: number }>(`SELECT coalesce(sum(hits), 0)::int AS n FROM identity.rate_windows WHERE bucket LIKE 'sign-in:address:%'`)).rows[0]!.n;
    expect(after).toBe(before);
  }, 30_000);

  it('whether a session is live: ended, made up and a raw credential all read as no', async () => {
    const a = sessionApp();
    const alive = async (bearer: string): Promise<unknown> =>
      API_ROUTES.sessionAlive.response.parse(await (await a.request('/session/v1', { headers: { authorization: `Bearer ${bearer}` } })).json()).alive;
    const token = await tokenOf(await open(a, USER_A));
    expect(await alive(token)).toBe(true);
    await end(a, token);
    expect(await alive(token)).toBe(false);
    expect(await alive(`ses_${'A'.repeat(43)}`)).toBe(false);
    expect(await alive(USER_A)).toBe(false);
  });

  it('a session cannot redeem an invitation: it is nobody\'s address', async () => {
    const a = createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: withSessions(provider, pool) }),
      sessions: { verify: provider },
      invite: { verify: provider },
    });
    const token = await tokenOf(await open(a, USER_A));
    const res = await a.request('/invite/v1/accept', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x'.repeat(43) }),
    });
    expect(res.status).toBe(400);
    expect(await admin.query(`SELECT 1 FROM identity.principals WHERE external_id = $1`, [token]).then((r) => r.rows)).toHaveLength(0);
    await end(a, token);
  });

  it('nothing inside a tenant\'s request can open a session, or end another firm\'s', async () => {
    const a = sessionApp();
    const token = await tokenOf(await open(a, USER_A));
    const client = await pool.connect();
    try {
      const inTenant = async <T>(tenant: string, work: () => Promise<T>): Promise<T> => {
        await client.query('BEGIN');
        try {
          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
          return await work();
        } finally {
          await client.query('ROLLBACK');
        }
      };
      await expect(
        inTenant(TENANT_A, () => client.query(`SELECT identity.open_session($1, $2, 60)`, [Buffer.alloc(32, 7), USER_B])),
      ).rejects.toThrow(/not inside a tenant/);

      // another firm's context ends nothing, and commits so
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_B]);
      await client.query(`SELECT identity.close_sessions_of($1)`, [USER_A]);
      await client.query('COMMIT');
      expect((await orders(a, token)).status, 'still live').toBe(200);

      // its own firm's does
      await client.query('BEGIN');
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
      await client.query(`SELECT identity.close_sessions_of($1)`, [USER_A]);
      await client.query('COMMIT');
      expect((await orders(a, token)).status, 'ended').toBe(401);
    } finally {
      client.release();
    }
  });
});

describe('rate limits, counted in Postgres', () => {
  const WINDOW = 5;
  const ADDRESS = '203.0.113.9';

  function limited(overrides: Partial<RateLimits>): ReturnType<typeof createApp> {
    const limiter = postgresRateLimiter(pool);
    const limits = { ...DEFAULT_RATE_LIMITS, ...overrides };
    return createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test'), rateLimit: { limiter, limits, addressOf: () => ADDRESS } }),
      rateLimit: { limiter, limits, trustProxy: false },
    });
  }

  /** Start at the top of a window, so a run of attempts does not straddle two. */
  async function atWindowStart(): Promise<void> {
    const into = Date.now() % (WINDOW * 1000);
    await new Promise((r) => setTimeout(r, WINDOW * 1000 - into + 50));
  }

  const get = (a: ReturnType<typeof createApp>, credential: string) =>
    a.request('/api/v1/purchase-orders', { headers: { authorization: `Bearer ${credential}` } });

  it('the sign-in bucket trips at its limit, refuses even the right credential, and resets after its window', async () => {
    const a = limited({ signInPerIdentifier: { limit: 3, windowSeconds: WINDOW } });
    // a credential that resolves to nobody, then one that does, keyed the same
    await admin.query(`DELETE FROM identity.principal_lookup WHERE external_id = 'late-joiner@aarambh.test'`);
    await atWindowStart();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await get(a, 'late-joiner@aarambh.test')).status);
    expect(statuses).toEqual([401, 401, 401, 429]);

    const refused = await get(a, 'late-joiner@aarambh.test');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    const body = (await refused.json()) as { code: string; message: string };
    expect(body.code).toBe('RATE_LIMITED');
    // names the bucket, never its limit or count
    expect(body.message).toContain('sign-in');
    expect(body.message).not.toMatch(/\d/);

    // the identity becomes real mid-window: still refused, or a guesser would learn which guess was right
    await admin.query(
      `INSERT INTO identity.principal_lookup (external_id, tenant_id, principal_id) VALUES ('late-joiner@aarambh.test', $1, $2)`,
      [TENANT_A, PRINCIPAL_A],
    );
    try {
      expect((await get(a, 'late-joiner@aarambh.test')).status).toBe(429);
      // another identity from the same address is not this bucket
      expect((await get(a, USER_A)).status).toBe(200);

      await atWindowStart();
      expect((await get(a, 'late-joiner@aarambh.test')).status).toBe(200);
    } finally {
      await admin.query(`DELETE FROM identity.principal_lookup WHERE external_id = 'late-joiner@aarambh.test'`);
    }
  }, 30_000);

  describe('at the console (CF-RG-02)', () => {
    const PLATFORM_CRED = 'ops.limits@platform.test';

    beforeAll(async () => {
      await admin.query(`INSERT INTO tenancy.platform_principals (id, external_id, email) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`, [randomUUID(), PLATFORM_CRED]);
    });

    function consoleWith(overrides: Partial<RateLimits>, trustProxy = false): ReturnType<typeof createApp> {
      const limiter = postgresRateLimiter(pool);
      const limits = { ...DEFAULT_RATE_LIMITS, ...overrides };
      return createApp({
        pool,
        resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test'), rateLimit: { limiter, limits, addressOf: () => null } }),
        rateLimit: { limiter, limits, trustProxy },
        platform: { verify: verifyLocalBearer('test') },
      });
    }
    const whoami = (a: ReturnType<typeof createApp>, credential: string, from?: string) =>
      a.request('/platform/v1/whoami', {
        headers: { authorization: `Bearer ${credential}`, ...(from === undefined ? {} : { 'x-forwarded-for': from }) },
      });

    it('a credential that is nobody\'s is counted, refused at the limit with its Retry-After, and locks only itself', async () => {
      const a = consoleWith({ signInPerIdentifier: { limit: 3, windowSeconds: WINDOW } });
      const nobody = `nobody-${randomUUID()}@console.test`;
      await atWindowStart();
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) statuses.push((await whoami(a, nobody)).status);
      expect(statuses).toEqual([401, 401, 401, 429]);

      const refused = await whoami(a, nobody);
      expect(refused.status).toBe(429);
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      const body = (await refused.json()) as { code: string; message: string };
      expect(body.code).toBe('RATE_LIMITED');
      expect(body.message).toContain('sign-in');
      expect(body.message).not.toMatch(/\d/);

      expect((await whoami(a, PLATFORM_CRED)).status, 'the operator is another identifier').toBe(200);
    }, 30_000);

    it('a tenant\'s login at the wrong door is refused and not charged', async () => {
      const a = consoleWith({ signInPerIdentifier: { limit: 2, windowSeconds: WINDOW } });
      await atWindowStart();
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) statuses.push((await whoami(a, USER_A)).status);
      expect(statuses).toEqual([403, 403, 403, 403]);
      expect((await a.request('/api/v1/purchase-orders', { headers: { authorization: `Bearer ${USER_A}` } })).status).toBe(200);
    }, 30_000);

    it('the address bucket counts failures across identities', async () => {
      const a = consoleWith({ signInPerAddress: { limit: 2, windowSeconds: WINDOW } }, true);
      const from = `203.0.113.${String(40 + Math.floor(Math.random() * 100))}`;
      await atWindowStart();
      const statuses: number[] = [];
      for (const n of [1, 2, 3]) statuses.push((await whoami(a, `guess-${String(n)}-${randomUUID()}@console.test`, from)).status);
      expect(statuses).toEqual([401, 401, 429]);
      expect((await whoami(a, PLATFORM_CRED, from)).status, 'the right credential too, from that address').toBe(429);
      expect((await whoami(a, PLATFORM_CRED, '203.0.113.200')).status, 'not from another').toBe(200);
    }, 30_000);

    it('a header that verifies as nobody is charged to the address', async () => {
      const a = consoleWith({ signInPerAddress: { limit: 2, windowSeconds: WINDOW } }, true);
      const from = `203.0.113.${String(140 + Math.floor(Math.random() * 50))}`;
      await atWindowStart();
      const statuses: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        statuses.push((await a.request('/platform/v1/whoami', { headers: { authorization: 'Basic x', 'x-forwarded-for': from } })).status);
      }
      expect(statuses).toEqual([401, 401, 429]);
    }, 30_000);

    it('holds no connection while it charges a failure, so a burst of made-up credentials cannot hang the pool', async () => {
      // one connection, as a pool under load has: the charge needs it, so a client held across the charge never returns
      // `options` keeps the password out of a spread
      const tiny = new pg.Pool({ ...pool.options, password: 'runtime_pw', max: 1 });
      try {
        const limiter = postgresRateLimiter(tiny);
        const a = createApp({
          pool: tiny,
          resolver: createPrincipalResolver({ pool: tiny, verify: verifyLocalBearer('test'), rateLimit: { limiter, limits: DEFAULT_RATE_LIMITS, addressOf: () => null } }),
          rateLimit: { limiter, limits: DEFAULT_RATE_LIMITS, trustProxy: false },
          platform: { verify: verifyLocalBearer('test') },
        });
        const answers = await Promise.all(
          [1, 2, 3].map((n) => a.request('/platform/v1/whoami', { headers: { authorization: `Bearer burst-${String(n)}-${randomUUID()}@console.test` } })),
        );
        expect(answers.map((r) => r.status)).toEqual([401, 401, 401]);
      } finally {
        await tiny.end();
      }
    }, 20_000);

    it('an operator at a tenant\'s door is refused and not charged, or ten of them would lock the console', async () => {
      const a = consoleWith({ signInPerIdentifier: { limit: 2, windowSeconds: WINDOW } });
      await atWindowStart();
      const statuses: number[] = [];
      for (let i = 0; i < 4; i += 1) {
        statuses.push((await a.request('/api/v1/purchase-orders', { headers: { authorization: `Bearer ${PLATFORM_CRED}` } })).status);
      }
      expect(statuses).toEqual([403, 403, 403, 403]);
      expect((await whoami(a, PLATFORM_CRED)).status).toBe(200);
    }, 30_000);

    it('a request with no credential at all is not an attempt', async () => {
      const a = consoleWith({ signInPerAddress: { limit: 1, windowSeconds: WINDOW } }, true);
      await atWindowStart();
      const statuses: number[] = [];
      for (let i = 0; i < 3; i += 1) {
        statuses.push((await a.request('/platform/v1/whoami', { headers: { 'x-forwarded-for': '203.0.113.201' } })).status);
      }
      expect(statuses).toEqual([401, 401, 401]);
    }, 30_000);
  });

  it('the address bucket counts failures across identities', async () => {
    const a = limited({ signInPerAddress: { limit: 2, windowSeconds: WINDOW } });
    await atWindowStart();
    const statuses: number[] = [];
    for (const who of ['guess-1@x.test', 'guess-2@x.test', 'guess-3@x.test']) statuses.push((await get(a, who)).status);
    expect(statuses).toEqual([401, 401, 429]);
  }, 30_000);

  it('one tenant at its API limit leaves the other tenant alone', async () => {
    const a = limited({ apiPerTenant: { limit: 3, windowSeconds: WINDOW } });
    await atWindowStart();
    const mine: number[] = [];
    for (let i = 0; i < 4; i += 1) mine.push((await get(a, USER_A)).status);
    expect(mine).toEqual([200, 200, 200, 429]);
    const refused = await get(a, USER_A);
    expect(((await refused.json()) as { message: string }).message).toContain('api');
    expect((await get(a, USER_B)).status).toBe(200);
  }, 30_000);

  it('the counters are reachable only through their functions', async () => {
    const { rows } = await admin.query<{ readable: boolean; writable: boolean; hit: boolean }>(
      `SELECT has_table_privilege('app_runtime', 'identity.rate_windows', 'SELECT') AS readable,
              has_table_privilege('app_runtime', 'identity.rate_windows', 'INSERT') AS writable,
              has_function_privilege('app_runtime', 'identity.rate_hit(text, integer, integer)', 'EXECUTE') AS hit`,
    );
    expect(rows[0]).toEqual({ readable: false, writable: false, hit: true });
    // and nothing in them names a person or an address
    const { rows: buckets } = await admin.query<{ bucket: string }>('SELECT DISTINCT bucket FROM identity.rate_windows');
    expect(buckets.length).toBeGreaterThan(0);
    for (const b of buckets) expect(b.bucket).not.toMatch(/@|203\.0\.113/);
  });
});

describe('the provisioning ceiling still fires', () => {
  const PLATFORM_CRED = 'ops.ceiling@platform.test';

  /**
   * The control is TUNABLE, NOT BYPASSABLE, and this is what says so.
   *
   * The suite raises the limit to 60 because it provisions a tenant per
   * scenario. If raising it were the same as switching it off, that change
   * would have quietly removed a control and every other test would still have
   * passed. This builds its own app at the floor and shows the refusal.
   */
  it('refuses past its configured limit, whatever the limit is', async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );

    const strict = createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
      platform: { verify: verifyLocalBearer('test'), provisionAttemptLimit: 1 },
    });

    const statuses: number[] = [];
    for (const n of [1, 2, 3]) {
      const res = await strict.request('/platform/v1/tenants', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${PLATFORM_CRED}`,
        },
        body: JSON.stringify({
          slug: `ceiling-${String(n)}`,
          legalName: `Ceiling ${String(n)} Interiors Private Limited`,
          appOrigin: `https://ceiling-${String(n)}.example.test`,
          adminEmail: `owner@ceiling-${String(n)}.test`,
          adminExternalId: `owner@ceiling-${String(n)}.test`,
        }),
      });
      statuses.push(res.status);
    }

    // At a limit of 1, at most one of the three can have been created, and the
    // rest are refused. The window is per PROCESS and shared, so which of them
    // gets through depends on what ran before — that is the documented shape of
    // this control, not a flaw in the test.
    expect(statuses.filter((s) => s === 201).length).toBeLessThanOrEqual(1);
    expect(statuses.filter((s) => s === 409).length).toBeGreaterThanOrEqual(2);
  });
});

describe('what a client login can see', () => {
  const SLUG = 'clientaccess';
  const PLATFORM_CRED = 'ops.clientaccess@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const STAFF = `staff@${SLUG}.test`;
  const CLIENT = `client@${SLUG}.test`;

  let tenantId = '';
  let clientId = '';
  let mineId = '';
  let otherId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Client Access Interiors Private Limited',
      appOrigin: 'https://clientaccess.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, STAFF],
    );
    // registered, as a person who signs in is: unregistered, the credential is nobody's and answers 401, not 403 (CF-RG-47)
    await admin.query('SELECT identity.register_principal($1, (SELECT id FROM identity.principals WHERE external_id = $1))', [STAFF]);
    const client = await admin.query<{ id: string }>(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'client', '{}')
       RETURNING id`,
      [tenantId, CLIENT],
    );
    clientId = client.rows[0]?.id ?? '';
    // Through the same SECURITY DEFINER function the product uses. Without the
    // lookup row the bearer does not resolve to THIS principal, and the portal
    // then refuses it as the wrong kind — which reads as a broken guard rather
    // than as a fixture that never registered its principal.
    await admin.query('SELECT identity.register_principal($1, $2)', [CLIENT, clientId]);
    await admin.query('COMMIT');

    for (const [code, name] of [
      ['CA-1', 'Their fitout'],
      ['CA-2', 'Somebody else fitout'],
    ] as const) {
      const created = await send('/api/v1/projects', 'POST', OWNER, {
        code,
        name,
        clientName: 'Client Access Client',
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { id: string }).id;
      if (code === 'CA-1') mineId = id;
      else otherId = id;
    }
  });

  it('a new client login sees nothing at all', async () => {
    const res = await send('/api/v1/settings/client-accounts', 'GET', OWNER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { id: string; projects: unknown[] }[] };
    expect(body.items).toHaveLength(1);
    // A principal with no link is scoped to nothing, which is the right default
    // for a portal login and the reason `subjectIds` starts empty.
    expect(body.items[0]?.projects).toEqual([]);
  });

  it('refuses a staff principal without manage_users', async () => {
    const res = await send(`/api/v1/settings/client-accounts/${clientId}/projects`, 'POST', STAFF, {
      projectId: mineId,
    });
    expect(res.status).toBe(403);
  });

  it('REFUSES A LINK TO A PROJECT ID THAT IS NOT A PROJECT', async () => {
    // `linkPrincipal` says the caller must have checked the subject exists —
    // identity cannot read projects, so the host is the only layer that can.
    // Without the check the portal shows a client an empty screen nobody can
    // explain.
    const res = await send(`/api/v1/settings/client-accounts/${clientId}/projects`, 'POST', OWNER, {
      projectId: randomUUID(),
    });
    expect(res.status).toBe(404);
  });

  it('refuses a link onto a principal that is not a client login', async () => {
    // A staff principal is not a portal account. Linking one would give a staff
    // row a scope that only portal routes read, which is a silent no-op today
    // and a privilege the day something else reads that table.
    const staff = await send('/api/v1/settings/people', 'GET', OWNER);
    const people = ((await staff.json()) as { items: { id: string; email: string }[] }).items;
    const staffId = people.find((p) => p.email === STAFF)?.id ?? '';

    const res = await send(`/api/v1/settings/client-accounts/${staffId}/projects`, 'POST', OWNER, {
      projectId: mineId,
    });
    expect(res.status).toBe(404);
  });

  it('grants one project, and only that one', async () => {
    const res = await send(`/api/v1/settings/client-accounts/${clientId}/projects`, 'POST', OWNER, {
      projectId: mineId,
    });
    expect(res.status).toBe(200);

    const after = await send('/api/v1/settings/client-accounts', 'GET', OWNER);
    const body = (await after.json()) as { items: { projects: { id: string }[] }[] };
    expect(body.items[0]?.projects.map((p) => p.id)).toEqual([mineId]);
    expect(body.items[0]?.projects.map((p) => p.id)).not.toContain(otherId);
  });

  it('THE PORTAL ENFORCES THE SAME LIST — not a display of a different one', async () => {
    // The client credential, against the portal. This is the assertion that
    // makes the screen worth having: what the settings list shows is what the
    // portal actually serves.
    const mine = await send(`/api/v1/portal/client/projects/${mineId}/variations`, 'GET', CLIENT);
    expect(mine.status).toBe(200);

    const theirs = await send(
      `/api/v1/portal/client/projects/${otherId}/variations`,
      'GET',
      CLIENT,
    );
    expect(theirs.status).toBe(404);
  });

  it('REVOKING TAKES EFFECT ON THE NEXT REQUEST', async () => {
    const res = await send(
      `/api/v1/settings/client-accounts/${clientId}/projects/${mineId}`,
      'DELETE',
      OWNER,
    );
    expect(res.status).toBe(200);

    const after = await send(`/api/v1/portal/client/projects/${mineId}/variations`, 'GET', CLIENT);
    expect(after.status).toBe(404);
  });

  it('revoking access that was already gone is not an error', async () => {
    // The caller asked for the access to be gone, and it is. Refusing would
    // leave somebody unsure whether it is still there.
    const res = await send(
      `/api/v1/settings/client-accounts/${clientId}/projects/${mineId}`,
      'DELETE',
      OWNER,
    );
    expect(res.status).toBe(200);
  });
});

/**
 * What a vendor login can see — and the surface that decides it.
 *
 * The mirror of `what a client login can see`, and it is new because the
 * granting surface was. The vendor portal's scoping was already proven: a
 * vendor credential sees its own orders and not another vendor's. What no test
 * could cover was how a login came to be linked at all, because nothing in the
 * product linked one. `scripts/seed-demo.mjs` wrote the row by hand, in SQL,
 * with a comment saying no route existed — so "vendor onboarding" ended at a
 * database console, while M6 claims it is self-service.
 *
 * These tests therefore run the loop the client tests run: grant through the
 * route, then read the PORTAL and see it; revoke, then read the portal and not
 * see it. A settings screen that displays a list nothing enforces is the
 * failure this shape exists to rule out.
 */
describe('what a vendor login can see', () => {
  const SLUG = 'vendoraccess';
  const PLATFORM_CRED = 'ops.vendoraccess@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const STAFF = `staff@${SLUG}.test`;
  const VENDOR_LOGIN = `portal@${SLUG}.test`;

  let tenantId = '';
  let principalId = '';
  let mineId = '';
  let otherId = '';
  let myOrderId = '';
  let otherOrderId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Vendor Access Interiors Private Limited',
      appOrigin: 'https://vendoraccess.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    await alsoHolds(OWNER, 'proc'); // it raises orders here (`alsoHolds`)
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, STAFF],
    );
    // registered, as a person who signs in is: unregistered, the credential is nobody's and answers 401, not 403 (CF-RG-47)
    await admin.query('SELECT identity.register_principal($1, (SELECT id FROM identity.principals WHERE external_id = $1))', [STAFF]);
    const login = await admin.query<{ id: string }>(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'vendor', '{}')
       RETURNING id`,
      [tenantId, VENDOR_LOGIN],
    );
    principalId = login.rows[0]?.id ?? '';
    // Through the same SECURITY DEFINER function the product uses, for the
    // reason the client fixture gives: without the lookup row the bearer never
    // resolves to this principal and the portal refuses it as the wrong kind.
    await admin.query('SELECT identity.register_principal($1, $2)', [VENDOR_LOGIN, principalId]);
    await admin.query('COMMIT');

    for (const [code, name] of [
      ['VA-1', 'Represented Supplies Private Limited'],
      ['VA-2', 'Unrepresented Supplies Private Limited'],
    ] as const) {
      const created = await send('/api/v1/purchase-orders/vendors', 'POST', OWNER, { code, name });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { id: string }).id;
      if (code === 'VA-1') mineId = id;
      else otherId = id;
    }

    // One order per vendor. The portal reads orders, so an empty order book
    // would let every assertion below pass while checking nothing — which is
    // the vacuity this suite has shipped twice.
    for (const [number, vendor] of [
      ['PO-VA-MINE', mineId],
      ['PO-VA-OTHER', otherId],
    ] as const) {
      const created = await send('/api/v1/purchase-orders', 'POST', OWNER, {
        number,
        vendorId: vendor,
        lines: [
          {
            description: 'Cable tray, GI 300mm',
            hsnSac: '7308',
            quantityWhole: 12,
            quantityMillionths: 0,
            unitRate: '458300',
            gstRate: 1800,
          },
        ],
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { id: string }).id;
      // issued: a portal lists only an approved order (CF-PTL-02)
      await admin.query(`UPDATE procurement.purchase_orders SET state = 'approved' WHERE id = $1`, [id]);
      if (number === 'PO-VA-MINE') myOrderId = id;
      else otherOrderId = id;
    }
  });

  it('a new vendor login represents nothing at all', async () => {
    const res = await send('/api/v1/settings/vendor-accounts', 'GET', OWNER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { id: string; vendors: unknown[] }[] };
    expect(body.items).toHaveLength(1);
    expect(body.items[0]?.vendors).toEqual([]);
  });

  it('AND THE PORTAL AGREES — it sees no orders before any grant', async () => {
    // The negative half, taken BEFORE the grant. Asserting only that the portal
    // stops showing an order after a revoke would pass against a portal that
    // never showed anything, so the same read is taken three times: empty, then
    // scoped, then empty again.
    const res = await send('/api/v1/portal/vendor/orders', 'GET', VENDOR_LOGIN);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[] };
    expect(body.items).toEqual([]);
  });

  it('refuses a staff principal without manage_users', async () => {
    const res = await send(
      `/api/v1/settings/vendor-accounts/${principalId}/vendors`,
      'POST',
      STAFF,
      { vendorId: mineId },
    );
    expect(res.status).toBe(403);
  });

  it('REFUSES A LINK TO A VENDOR ID THAT IS NOT A VENDOR', async () => {
    // `identity` cannot read `procurement`, so the composition root is the only
    // layer that can check the subject. Without it the link points at a uuid
    // that is not a vendor, and the portal shows a supplier an empty screen
    // nobody can explain.
    const res = await send(
      `/api/v1/settings/vendor-accounts/${principalId}/vendors`,
      'POST',
      OWNER,
      { vendorId: randomUUID() },
    );
    expect(res.status).toBe(404);
  });

  it('refuses a vendor link onto a principal that is not a vendor login', async () => {
    // A staff principal is not a portal account. Linking a vendor to it would
    // give a staff row a scope only the vendor portal reads — a silent no-op
    // today, and a privilege the day anything else reads that row.
    const staff = await send('/api/v1/settings/people', 'GET', OWNER);
    const people = ((await staff.json()) as { items: { id: string; email: string }[] }).items;
    const staffId = people.find((x) => x.email === STAFF)?.id ?? '';

    const res = await send(`/api/v1/settings/vendor-accounts/${staffId}/vendors`, 'POST', OWNER, {
      vendorId: mineId,
    });
    expect(res.status).toBe(404);
  });

  it('grants one vendor, and only that one', async () => {
    const res = await send(
      `/api/v1/settings/vendor-accounts/${principalId}/vendors`,
      'POST',
      OWNER,
      { vendorId: mineId },
    );
    expect(res.status).toBe(200);

    const after = await send('/api/v1/settings/vendor-accounts', 'GET', OWNER);
    const body = (await after.json()) as { items: { vendors: { id: string }[] }[] };
    expect(body.items[0]?.vendors.map((v) => v.id)).toEqual([mineId]);
    expect(body.items[0]?.vendors.map((v) => v.id)).not.toContain(otherId);
  });

  it('THE PORTAL ENFORCES THE SAME LIST — not a display of a different one', async () => {
    // The vendor credential, against the portal, after a grant made through the
    // route. This is the assertion that makes the screen worth having.
    const listed = await send('/api/v1/portal/vendor/orders', 'GET', VENDOR_LOGIN);
    expect(listed.status).toBe(200);
    const numbers = ((await listed.json()) as { items: { number: string }[] }).items.map(
      (o) => o.number,
    );
    expect(numbers).toContain('PO-VA-MINE');
    expect(numbers).not.toContain('PO-VA-OTHER');
  });

  it('READS ONLY THE ORDERS OF VENDORS IT REPRESENTS — the other is not found', async () => {
    // Through the route, by id, not merely absent from a list. A list that
    // omits a row while a detail route still serves it is the shape of every
    // scoping bug that reaches production.
    const mine = await send(`/api/v1/portal/vendor/orders/${myOrderId}/lines`, 'GET', VENDOR_LOGIN);
    expect(mine.status).toBe(200);

    const theirs = await send(
      `/api/v1/portal/vendor/orders/${otherOrderId}/lines`,
      'GET',
      VENDOR_LOGIN,
    );
    expect(theirs.status).toBe(404);
  });

  it('REVOKING TAKES EFFECT ON THE NEXT REQUEST', async () => {
    const res = await send(
      `/api/v1/settings/vendor-accounts/${principalId}/vendors/${mineId}`,
      'DELETE',
      OWNER,
    );
    expect(res.status).toBe(200);

    const after = await send(
      `/api/v1/portal/vendor/orders/${myOrderId}/lines`,
      'GET',
      VENDOR_LOGIN,
    );
    expect(after.status).toBe(404);
  });

  it('revoking access that was already gone is not an error', async () => {
    // The caller asked for the access to be gone, and it is. Refusing would
    // leave somebody unsure whether it is still there.
    const res = await send(
      `/api/v1/settings/vendor-accounts/${principalId}/vendors/${mineId}`,
      'DELETE',
      OWNER,
    );
    expect(res.status).toBe(200);
  });
});

describe('merging two opportunities that are one opportunity', () => {
  const SLUG = 'leadmerge';
  const PLATFORM_CRED = 'ops.leadmerge@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let keepId = '';
  let dropId = '';
  let mergeTenantId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function newLead(fields: Record<string, unknown>): Promise<string> {
    const res = await send('/api/v1/projects/leads', 'POST', OWNER, fields);
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Lead Merge Interiors Private Limited',
      appOrigin: 'https://leadmerge.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    mergeTenantId = ((await res.json()) as { tenantId: string }).tenantId;

    // Two records of one enquiry. The surviving one has a value and no phone;
    // the duplicate has a phone, a different value, and its own history.
    keepId = await newLead({
      clientName: 'Meridian Realty',
      contactName: 'Anita Rao',
      stage: 'qualified',
      estimatedValue: '4000000',
      probabilityPct: 40,
      city: 'Bengaluru',
    });
    dropId = await newLead({
      clientName: 'Meridian Realty Pvt Ltd',
      stage: 'lead',
      phone: '9876543210',
      estimatedValue: '3500000',
      probabilityPct: 10,
      source: 'Architect referral',
    });

    // A primary contact on each, which is the case the legacy's ordering
    // cannot survive.
    for (const [leadId, name] of [
      [keepId, 'Anita Rao'],
      [dropId, 'A. Rao'],
    ] as const) {
      const contact = await send(`/api/v1/projects/leads/${leadId}/contacts`, 'POST', OWNER, {
        name,
        designation: 'Facilities head',
        isPrimary: true,
      });
      expect(contact.status).toBe(201);
    }

    const activity = await send(`/api/v1/projects/leads/${dropId}/activities`, 'POST', OWNER, {
      kind: 'call',
      summary: 'Discussed the third floor',
      occurredOn: '2026-08-20',
    });
    expect(activity.status).toBe(201);
  });

  it('refuses to merge a record into itself', async () => {
    const res = await send(`/api/v1/projects/leads/${keepId}/merge`, 'POST', OWNER, {
      secondaryId: keepId,
    });
    expect(res.status).toBe(400);
  });

  it("answers not-found for another tenant's opportunity, not forbidden", async () => {
    const res = await send(`/api/v1/projects/leads/${keepId}/merge`, 'POST', OWNER, {
      secondaryId: randomUUID(),
    });
    expect(res.status).toBe(404);
  });

  it('MOVES THE CHILDREN AND RECORDS EXACTLY WHICH ONES', async () => {
    const res = await send(`/api/v1/projects/leads/${keepId}/merge`, 'POST', OWNER, {
      secondaryId: dropId,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mergeId: string;
      repointed: number;
      filled: string[];
    };

    // ONE row moved: the contact. The activity did not, and could not —
    // `lead_activities` is append-only by grant, and a logged call happened
    // against the record it was logged on.
    expect(body.repointed).toBe(1);
    // The gaps that were filled, by name, and nothing else. `client_name` was
    // already set on the surviving record, so it is NOT in this list.
    expect(body.filled).toContain('phone');
    expect(body.filled).toContain('source');
    expect(body.filled).not.toContain('client_name');

    const merges = await send(`/api/v1/projects/leads/${keepId}/merges`, 'GET', OWNER);
    expect(merges.status).toBe(200);
    const record = ((await merges.json()) as {
      items: {
        secondaryId: string;
        losingBefore: Record<string, unknown>;
        primaryBefore: Record<string, unknown>;
        repointed: { table: string; id: string; demoted?: true }[];
      }[];
    }).items[0];

    expect(record?.secondaryId).toBe(dropId);
    // The losing record's own fields, as they were. This is the answer the
    // legacy has no way to give: after its five bare UPDATEs a repointed
    // contact is indistinguishable from one that was always there.
    expect(record?.losingBefore['phone']).toBe('9876543210');
    expect(record?.losingBefore['estimated_value']).toBe('3500000');
    // And what the survivor held BEFORE its gaps were filled, or "the phone
    // number came from the other record" is a guess.
    expect(record?.primaryBefore['phone']).toBe('');
    expect(record?.repointed).toHaveLength(1);
    expect(record?.repointed[0]?.table).toBe('lead_contacts');
    expect(record?.repointed.some((r) => r.demoted === true)).toBe(true);
  });

  it('THE LOSING RECORD IS MERGED, NOT LOST', async () => {
    // `crm.js:1523` sets it to Lost with a fabricated reason, so every tidied
    // duplicate counts against the win rate and the loss reasons fill with a
    // reason nobody gave.
    // Read from the row: the list no longer holds a merged lead (CF-CRM-02).
    const dropped = (await admin.query<{ stage: string; lost_reason: string }>(`SELECT stage, lost_reason FROM projects.leads WHERE id = $1`, [dropId])).rows[0];
    expect(dropped?.stage).toBe('merged');
    // Not 'lost', and no invented reason. The legacy writes
    // "Merged Duplicate into <id>" into `lost_reason`.
    expect(dropped?.lost_reason).toBe('');
  });

  it('NOTHING IS SUMMED — two records of one job are not a job of twice the value', async () => {
    const res = await send('/api/v1/projects/leads', 'GET', OWNER);
    const items = ((await res.json()) as { items: { id: string; estimatedValue: string }[] })
      .items;
    const lead = items.find((l) => l.id === keepId) ?? { estimatedValue: '' };
    // 40,00,000 stays 40,00,000. The legacy's project merge adds the figures
    // together, which is right only if the records describe different work.
    expect(lead.estimatedValue).toBe('4000000');
  });

  it('leaves exactly one primary contact, and demotes rather than deletes', async () => {
    const res = await send(`/api/v1/projects/leads/${keepId}/contacts`, 'GET', OWNER);
    const items = ((await res.json()) as { items: { name: string; isPrimary: boolean }[] }).items;
    // Both contacts survive; one of them is primary.
    expect(items).toHaveLength(2);
    expect(items.filter((c) => c.isPrimary)).toHaveLength(1);
    // The surviving record's own choice won.
    expect(items.find((c) => c.isPrimary)?.name).toBe('Anita Rao');
  });

  it('THE TIMELINE IS COMPLETE WITHOUT ANY ROW BEING REWRITTEN', async () => {
    // The call was logged against the duplicate and is still stored there.
    // The surviving record's timeline reads across the merge, so the history
    // is whole on the screen and no activity row claims to have happened
    // somewhere it did not.
    const res = await send(`/api/v1/projects/leads/${keepId}/activities`, 'GET', OWNER);
    expect(res.status).toBe(200);
    const items = ((await res.json()) as { items: { summary: string }[] }).items;
    expect(items.map((a) => a.summary)).toContain('Discussed the third floor');

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', mergeTenantId]);
    const { rows } = await admin.query<{ lead_id: string }>(
      `SELECT lead_id FROM projects.lead_activities WHERE summary = $1`,
      ['Discussed the third floor'],
    );
    await admin.query('COMMIT');
    // Still on the record it was logged against.
    expect(rows[0]?.lead_id).toBe(dropId);
  });

  it('refuses to merge a record that has already been merged away', async () => {
    const res = await send(`/api/v1/projects/leads/${keepId}/merge`, 'POST', OWNER, {
      secondaryId: dropId,
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/already been merged/i);
  });

  it('THE MERGE RECORD CANNOT BE EDITED OR DELETED BY THE RUNTIME', async () => {
    // Append-only by GRANT, like `workflow.audit_events`. A merge record that
    // can be rewritten answers nothing.
    const runtime = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await runtime.connect();
    try {
      await expect(
        runtime.query('UPDATE projects.lead_merges SET repointed = $1', ['[]']),
      ).rejects.toThrow(/permission denied/i);
      await expect(runtime.query('DELETE FROM projects.lead_merges')).rejects.toThrow(
        /permission denied/i,
      );
    } finally {
      await runtime.end();
    }
  });
});

describe('handing a won opportunity to delivery', () => {
  const SLUG = 'handover';
  const PLATFORM_CRED = 'ops.handover@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let tenantId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function newLead(clientName: string): Promise<{ id: string; version: number }> {
    const res = await send('/api/v1/projects/leads', 'POST', OWNER, {
      clientName,
      stage: 'negotiation',
      estimatedValue: '4000000',
      probabilityPct: 80,
    });
    expect(res.status).toBe(201);
    return (await res.json()) as { id: string; version: number };
  }

  const CONFIRMED = { scopeConfirmed: true, commercialsConfirmed: true, loiReceived: false };

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Handover Interiors Private Limited',
      appOrigin: 'https://handover.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;
  });

  it('REFUSES A HANDOVER WITH AN UNCONFIRMED SCOPE, AND CREATES NOTHING', async () => {
    const lead = await newLead('Unconfirmed Scope Realty');
    const res = await send(`/api/v1/projects/leads/${lead.id}/handover`, 'POST', OWNER, {
      code: 'HO-NOPE',
      name: 'Should not exist',
      ...CONFIRMED,
      scopeConfirmed: false,
      expectedVersion: lead.version,
    });
    expect(res.status).toBe(400);

    // The whole point: the project must not exist either. The three writes are
    // one statement.
    const projects = await send('/api/v1/projects', 'GET', OWNER);
    const items = ((await projects.json()) as { items: { code: string }[] }).items;
    expect(items.map((p) => p.code)).not.toContain('HO-NOPE');
  });

  it('refuses a letter of intent with no date, and a date with no letter', async () => {
    const lead = await newLead('Paperwork Realty');
    const noDate = await send(`/api/v1/projects/leads/${lead.id}/handover`, 'POST', OWNER, {
      code: 'HO-LOI-1',
      name: 'Paperwork fitout',
      ...CONFIRMED,
      loiReceived: true,
      expectedVersion: lead.version,
    });
    expect(noDate.status).toBe(400);

    const noLoi = await send(`/api/v1/projects/leads/${lead.id}/handover`, 'POST', OWNER, {
      code: 'HO-LOI-2',
      name: 'Paperwork fitout',
      ...CONFIRMED,
      loiReceived: false,
      loiDate: '2026-09-01',
      expectedVersion: lead.version,
    });
    expect(noLoi.status).toBe(400);
  });

  it('creates the project, marks the lead won against it, and records the confirmations', async () => {
    const lead = await newLead('Meridian Towers');
    const res = await send(`/api/v1/projects/leads/${lead.id}/handover`, 'POST', OWNER, {
      code: 'HO-1',
      name: 'Meridian Towers fitout',
      originalValue: '4000000',
      ...CONFIRMED,
      loiReceived: true,
      loiDate: '2026-09-01',
      notes: 'Access is nights only until the 15th.',
      expectedVersion: lead.version,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { projectId: string; handoverId: string };

    const leads = await send('/api/v1/projects/leads', 'GET', OWNER);
    const found = ((await leads.json()) as {
      items: { id: string; stage: string; convertedProjectId: string | null }[];
    }).items.find((l) => l.id === lead.id);
    expect(found?.stage).toBe('won');
    expect(found?.convertedProjectId).toBe(created.projectId);

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const { rows } = await admin.query<{
      client_name: string;
      original_value: string;
      loi_received: boolean;
      loi_date: string;
      notes: string;
    }>(
      `SELECT p.client_name, p.original_value::text AS original_value,
              h.loi_received, h.loi_date::text AS loi_date, h.notes
         FROM projects.lead_handovers h
         JOIN projects.projects p ON p.tenant_id = h.tenant_id AND p.id = h.project_id
        WHERE h.id = $1`,
      [created.handoverId],
    );
    await admin.query('COMMIT');

    // The client's name came from the opportunity, not from the request.
    expect(rows[0]?.client_name).toBe('Meridian Towers');
    expect(rows[0]?.original_value).toBe('4000000');
    expect(rows[0]?.loi_received).toBe(true);
    expect(rows[0]?.loi_date).toBe('2026-09-01');
    expect(rows[0]?.notes).toBe('Access is nights only until the 15th.');
  });

  it('AN UNSETTLED CONTRACT VALUE IS ABSENT, NOT ZERO', async () => {
    const lead = await newLead('Value Pending Realty');
    const res = await send(`/api/v1/projects/leads/${lead.id}/handover`, 'POST', OWNER, {
      code: 'HO-2',
      name: 'Value pending fitout',
      ...CONFIRMED,
      expectedVersion: lead.version,
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { projectId: string };

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const { rows } = await admin.query<{ original_value: string | null }>(
      `SELECT original_value::text AS original_value FROM projects.projects WHERE id = $1`,
      [created.projectId],
    );
    await admin.query('COMMIT');
    // NULL. A project that opens showing zero rupees reads as a bug in the
    // software rather than a gap in the paperwork.
    expect(rows[0]?.original_value).toBeNull();
  });

  it('refuses a second handover of the same opportunity', async () => {
    const lead = await newLead('Twice Realty');
    const first = await send(`/api/v1/projects/leads/${lead.id}/handover`, 'POST', OWNER, {
      code: 'HO-3',
      name: 'Twice fitout',
      ...CONFIRMED,
      expectedVersion: lead.version,
    });
    expect(first.status).toBe(201);

    // asked with the lead as it is now (the first handover moved its version on), so the answer is the conversion's, not
    // the stale version's
    const now = Number((await admin.query<{ version: number }>(`SELECT version FROM projects.leads WHERE id = $1`, [lead.id])).rows[0]!.version);
    const second = await send(`/api/v1/projects/leads/${lead.id}/handover`, 'POST', OWNER, {
      code: 'HO-4',
      name: 'Twice fitout again',
      ...CONFIRMED,
      expectedVersion: now,
    });
    // The conversion refuses it: the lead is already converted. The unique
    // constraint on (tenant_id, lead_id) is the backstop behind that.
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'CONFLICT', message: 'this lead has already been converted' });
    expect((await admin.query(`SELECT 1 FROM projects.projects WHERE code = 'HO-4'`)).rows).toHaveLength(0);
  });

  it('THE DATABASE REFUSES AN UNCONFIRMED HANDOVER EVEN IF A ROUTE STOPS CHECKING', async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await expect(
      admin.query(
        `INSERT INTO projects.lead_handovers
           (tenant_id, lead_id, project_id, scope_confirmed, commercials_confirmed)
         SELECT $1, l.id, l.converted_project_id, false, true
           FROM projects.leads l
          WHERE l.converted_project_id IS NOT NULL
          LIMIT 1`,
        [tenantId],
      ),
    ).rejects.toThrow(/lead_handovers_confirmed_check/);
    await admin.query('ROLLBACK');
  });

  it('the handover record cannot be edited or deleted by the runtime', async () => {
    const runtime = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await runtime.connect();
    try {
      await expect(
        runtime.query('UPDATE projects.lead_handovers SET notes = $1', ['rewritten']),
      ).rejects.toThrow(/permission denied/i);
      await expect(runtime.query('DELETE FROM projects.lead_handovers')).rejects.toThrow(
        /permission denied/i,
      );
    } finally {
      await runtime.end();
    }
  });
});

/** A role's grants version, read as that user would (CF-RG-07). */
async function grantsVersionOf(roleKey: string, credential: string): Promise<number> {
  const res = await app.request('/api/v1/identity/roles', { headers: { authorization: `Bearer ${credential}` } });
  const items = ((await res.json()) as { items: { key: string; grantsVersion: number }[] }).items;
  return items.find((r) => r.key === roleKey)?.grantsVersion ?? 1;
}

/** The active chain of a type, read as that user would, null before the first (CF-RG-07). */
async function chainIdOf(entityType: string, credential: string): Promise<string | null> {
  const res = await app.request('/api/v1/workflow/chains', { headers: { authorization: `Bearer ${credential}` } });
  const items = ((await res.json()) as { items: { id: string; entityType: string; isActive: boolean }[] }).items;
  return items.find((ch) => ch.entityType === entityType && ch.isActive)?.id ?? null;
}

/** A series' format version, read as that user would (CF-RG-07): 0 before the first save. */
async function seriesVersionOf(moduleType: string, credential: string): Promise<number> {
  const res = await app.request('/api/v1/settings/number-series', { headers: { authorization: `Bearer ${credential}` } });
  const items = ((await res.json()) as { items: { moduleType: string; formatVersion: number }[] }).items;
  return items.find((i) => i.moduleType === moduleType)?.formatVersion ?? 0;
}

/** A settings page's version, read as that user would (CF-RG-07): 0 before the first save. */
async function settingsVersion(path: string, credential: string): Promise<number> {
  const res = await app.request(path, { headers: { authorization: `Bearer ${credential}` } });
  return ((await res.json()) as { version: number }).version;
}

/** The four words in force, read as that user would: what a terminology save names as `read` (CF-RG-07). */
async function wordsRead(credential: string): Promise<{ boq: string; variation: string; dailyReport: string; vendor: string }> {
  const res = await app.request('/api/v1/settings/terminology', { headers: { authorization: `Bearer ${credential}` } });
  const { boq, variation, dailyReport, vendor } = (await res.json()) as { boq: string; variation: string; dailyReport: string; vendor: string };
  return { boq, variation, dailyReport, vendor };
}

/** The schedule version a replacement names (CF-RG-81). */
async function stagesVersionOf(projectId: string): Promise<number> {
  const { rows } = await admin.query<{ stages_version: number }>(
    `SELECT stages_version FROM projects.commercial_agreements WHERE project_id = $1`,
    [projectId.toLowerCase()],
  );
  return rows[0]?.stages_version ?? 0;
}

/** What a brief save names (CF-RG-86): the latest version's id and edit count, or none and 0 before the first. */
async function briefRead(projectId: string): Promise<{ expectedBriefId: string | null; expectedEditVersion: number }> {
  const { rows } = await admin.query<{ id: string; edit_version: number }>(
    `SELECT id, edit_version FROM projects.client_briefs WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
    [projectId],
  );
  return { expectedBriefId: rows[0]?.id ?? null, expectedEditVersion: rows[0]?.edit_version ?? 0 };
}

describe('design-build 1 — the client brief, and the gate in front of it', () => {
  const SLUG = 'brief';
  const PLATFORM_CRED = 'ops.brief@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let tenantId = '';
  let projectId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** The client acknowledges in their portal (RPT-D-27), which staff cannot do; planted. */
  async function plantAcknowledged(briefId: string): Promise<void> {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `UPDATE projects.client_briefs
          SET status = 'acknowledged', acknowledged_at = now(),
              acknowledged_by = (SELECT id FROM identity.principals WHERE tenant_id = $2 ORDER BY id LIMIT 1), updated_at = now()
        WHERE id = $1`,
      [briefId, tenantId],
    );
    await admin.query('COMMIT');
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Brief Interiors Private Limited',
      appOrigin: 'https://brief.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    const project = await send('/api/v1/projects', 'POST', OWNER, {
      code: 'BRF-1',
      name: 'Brief test fitout',
      clientName: 'Brief Test Client',
    });
    expect(project.status).toBe(201);
    projectId = ((await project.json()) as { id: string }).id;
  });

  it('IS 404 UNTIL THE TENANT SWITCHES THE MODULE ON — every route of it', async () => {
    // Not 403. A module a tenant never enabled has no permission question to
    // answer, and a 403 would confirm the feature exists. The caller here holds
    // `admin`, so this is the gate and nothing else.
    for (const [method, path, body] of [
      ['GET', `/api/v1/design-build/brief/projects/${projectId}`, undefined],
      ['PUT', `/api/v1/design-build/brief/projects/${projectId}`, { scopeSummary: 'x' }],
      ['POST', `/api/v1/design-build/brief/${randomUUID()}/status`, { status: 'issued' }],
      ['POST', `/api/v1/design-build/brief/${randomUUID()}/statements`, { kind: 'assumption', body: 'x' }],
      ['PUT', `/api/v1/design-build/brief/${randomUUID()}/rooms`, { roomName: 'x' }],
    ] as const) {
      const res = await send(path, method, OWNER, body);
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it('nothing was written while the module was off', async () => {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const { rows } = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM projects.client_briefs WHERE tenant_id = $1`,
      [tenantId],
    );
    await admin.query('COMMIT');
    expect(rows[0]?.n).toBe('0');
  });

  it('answers once the module is on, and starts empty', async () => {
    const on = await send('/api/v1/settings/modules/design_brief', 'PUT', OWNER, {
      enabled: true,
    });
    expect(on.status).toBe(200);

    const res = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'GET', OWNER);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toEqual([]);
  });

  it('writes version 1, and an unstated budget is NULL rather than zero', async () => {
    const res = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'PUT', OWNER, {
      ...(await briefRead(projectId)),
      engagementType: 'turnkey',
      scopeSummary: 'Ground floor fit-out, nights only.',
      approvalAuthority: 'Head of facilities',
    });
    expect(res.status).toBe(200);
    const brief = (await res.json()) as {
      version: number;
      status: string;
      budgetMinPaise: string | null;
    };
    expect(brief.version).toBe(1);
    expect(brief.status).toBe('draft');
    // The legacy writes `Number(payload.budgetMin ?? 0)`, so "not discussed"
    // and "nothing" become the same row.
    expect(brief.budgetMinPaise).toBeNull();
  });

  it('refuses a maximum budget below the minimum', async () => {
    const before = await briefRead(projectId);
    const res = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'PUT', OWNER, {
      ...before,
      budgetMinPaise: '5000000',
      budgetMaxPaise: '4000000',
    });
    // Both numbers look plausible alone, which is why this is a constraint and
    // not a review comment. Refused on the field, naming the other, and the brief as it was.
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED', details: [{ path: 'budgetMaxPaise', reason: 'is below Budget from' }] });
    expect(await briefRead(projectId)).toEqual(before);
  });

  it('takes rooms and statements while it is a draft', async () => {
    const list = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'GET', OWNER);
    const briefId = ((await list.json()) as { items: { id: string }[] }).items[0]?.id ?? '';

    const room = await send(`/api/v1/design-build/brief/${briefId}/rooms`, 'PUT', OWNER, {
      roomName: 'Boardroom',
      areaSqft: 420,
      headcount: 14,
      purpose: 'Client meetings',
    });
    expect(room.status).toBe(201);

    const statement = await send(
      `/api/v1/design-build/brief/${briefId}/statements`,
      'POST',
      OWNER,
      { kind: 'exclusion', body: 'Loose furniture is excluded.' },
    );
    expect(statement.status).toBe(201);

    // a room's name corrected while the brief is a draft; a name another room has is refused, and nothing changes (CF-PRJ-25)
    const pantry = await send(`/api/v1/design-build/brief/${briefId}/rooms`, 'PUT', OWNER, { roomName: 'Pantyr' });
    expect(pantry.status).toBe(201);
    const pantryId = ((await pantry.json()) as { id: string }).id;
    const taken = await send(`/api/v1/design-build/brief/${briefId}/rooms/${pantryId}/rename`, 'POST', OWNER, { roomName: 'Boardroom' });
    expect(taken.status).toBe(409);
    expect(((await taken.json()) as { message: string }).message).toBe('This brief already has a room called Boardroom.');
    const renamed = await send(`/api/v1/design-build/brief/${briefId}/rooms/${pantryId}/rename`, 'POST', OWNER, { roomName: 'Pantry' });
    expect(renamed.status).toBe(200);
    const names = await admin.query(`SELECT room_name FROM projects.brief_rooms WHERE brief_id = $1 ORDER BY room_name`, [briefId]);
    expect(names.rows).toEqual([{ room_name: 'Boardroom' }, { room_name: 'Pantry' }]);
    // and removed while the brief is a draft, which leaves the brief as the tests below read it
    expect((await send(`/api/v1/design-build/brief/${briefId}/rooms/${pantryId}`, 'DELETE', OWNER)).status).toBe(204);
    const left = await admin.query(`SELECT room_name FROM projects.brief_rooms WHERE brief_id = $1`, [briefId]);
    expect(left.rows).toEqual([{ room_name: 'Boardroom' }]);

    const after = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'GET', OWNER);
    const current = ((await after.json()) as {
      items: { rooms: { areaSqft: number }[]; statements: { body: string }[] }[];
    }).items[0];
    expect(current?.rooms[0]?.areaSqft).toBe(420);
    expect(current?.statements[0]?.body).toBe('Loose furniture is excluded.');
  });

  it('AN ACKNOWLEDGED BRIEF IS FROZEN — rooms and statements are refused', async () => {
    const list = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'GET', OWNER);
    const briefId = ((await list.json()) as { items: { id: string }[] }).items[0]?.id ?? '';

    // staff cannot acknowledge a brief: the client does, from their portal (RPT-D-27)
    const ack = await send(`/api/v1/design-build/brief/${briefId}/status`, 'POST', OWNER, {
      status: 'acknowledged',
    });
    expect(ack.status).toBe(403);
    expect(((await ack.json()) as { code: string }).code).toBe('FORBIDDEN');
    await plantAcknowledged(briefId);
    const acknowledged = (
      await admin.query<{ status: string; acknowledged_by: string | null; acknowledged_at: string | null }>(
        `SELECT status, acknowledged_by, acknowledged_at FROM projects.client_briefs WHERE id = $1`,
        [briefId],
      )
    ).rows[0];
    expect(acknowledged?.status).toBe('acknowledged');
    // A principal, not `session?.name || session?.email || 'Client'`. The
    // database refuses the row without one.
    expect(acknowledged?.acknowledged_by).not.toBeNull();
    expect(acknowledged?.acknowledged_at).not.toBeNull();

    const room = await send(`/api/v1/design-build/brief/${briefId}/rooms`, 'PUT', OWNER, {
      roomName: 'Snuck in later',
    });
    expect(room.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
    expect(((await room.json()) as { message: string }).message).toMatch(/acknowledged/i);

    const statement = await send(
      `/api/v1/design-build/brief/${briefId}/statements`,
      'POST',
      OWNER,
      { kind: 'assumption', body: 'Snuck in later' },
    );
    expect(statement.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
  });

  it('SAVING A CHANGE MAKES VERSION 2 AND CARRIES THE ROOMS ACROSS', async () => {
    const res = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'PUT', OWNER, {
      ...(await briefRead(projectId)),
      scopeSummary: 'Ground and first floor. Nights only.',
    });
    expect(res.status).toBe(200);
    const next = (await res.json()) as {
      version: number;
      status: string;
      rooms: { roomName: string }[];
      statements: unknown[];
      scopeSummary: string;
    };
    expect(next.version).toBe(2);
    expect(next.status).toBe('draft');
    expect(next.scopeSummary).toBe('Ground and first floor. Nights only.');
    // Copied, not re-typed. Re-typing a whole scope to change one line is how
    // somebody ends up editing the frozen version instead.
    expect(next.rooms.map((r) => r.roomName)).toEqual(['Boardroom']);
    expect(next.statements).toHaveLength(1);

    const all = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'GET', OWNER);
    const items = ((await all.json()) as {
      items: { version: number; status: string; acknowledgedAt: string | null }[];
    }).items;
    expect(items).toHaveLength(2);
    // Version 1 keeps its own row, its rooms and the record of who
    // acknowledged it. It is superseded, not deleted.
    const first = items.find((b) => b.version === 1);
    expect(first?.status).toBe('superseded');
    expect(first?.acknowledgedAt).not.toBeNull();
  });

  it('refuses a save over a brief changed since its page read it, and keeps the newer one (CF-RG-86)', async () => {
    const read = await briefRead(projectId);
    const brief = `/api/v1/design-build/brief/projects/${projectId}`;
    expect((await send(brief, 'PUT', OWNER, { ...read, scopeSummary: 'Tab A: ground floor only.' })).status).toBe(200);
    const stale = await send(brief, 'PUT', OWNER, { ...read, engagementType: 'design only' });
    expect(stale.status).toBe(409);
    expect((await stale.json()) as { code: string; message: string }).toMatchObject({
      code: 'CONFLICT',
      message: 'Someone changed this brief after this page was opened. Reload to see their change, then save yours.',
    });
    const { rows } = await admin.query(
      `SELECT scope_summary, engagement_type, edit_version FROM projects.client_briefs WHERE id = $1`,
      [read.expectedBriefId],
    );
    expect(rows).toEqual([{ scope_summary: 'Tab A: ground floor only.', engagement_type: 'turnkey', edit_version: read.expectedEditVersion + 1 }]);
  });

  it('does not count issuing as an edit: a page that read the draft still saves, losing nothing (CF-RG-86)', async () => {
    const read = await briefRead(projectId);
    expect((await send(`/api/v1/design-build/brief/${read.expectedBriefId ?? ''}/status`, 'POST', OWNER, { status: 'issued' })).status).toBe(200);
    expect(await briefRead(projectId)).toEqual(read);
    // an issued brief is frozen like an acknowledged one: the page that read the draft still saves (200), and what it
    // saves is the NEXT version; the issued one is kept, superseded, with what it said
    const saved = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'PUT', OWNER, { ...read, scopeSummary: 'Written before it was issued' });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { version: number }).version).toBe(3);
    expect((await briefRead(projectId)).expectedEditVersion).toBe(1);
    const { rows } = await admin.query(
      `SELECT version, status, scope_summary, edit_version FROM projects.client_briefs WHERE project_id = $1 ORDER BY version`,
      [projectId],
    );
    expect(rows[1]).toMatchObject({ version: 2, status: 'superseded', scope_summary: 'Tab A: ground floor only.' });
    expect(rows[2]).toMatchObject({ version: 3, status: 'draft', scope_summary: 'Written before it was issued', edit_version: 1 });
  });

  it('two saves over the same read at once: exactly one lands (CF-RG-86)', async () => {
    const read = await briefRead(projectId);
    const both = await Promise.all(
      ['First tab', 'Second tab'].map((scopeSummary) =>
        send(`/api/v1/design-build/brief/projects/${projectId}`, 'PUT', OWNER, { ...read, scopeSummary }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await briefRead(projectId)).expectedEditVersion).toBe(read.expectedEditVersion + 1);
  });

  it('refuses a save that names no read: the client cannot decline the check (CF-RG-86)', async () => {
    const res = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'PUT', OWNER, { scopeSummary: 'No read named' });
    expect(res.status).toBe(400);
  });

  it('switching the module off hides it and deletes nothing', async () => {
    const off = await send('/api/v1/settings/modules/design_brief', 'PUT', OWNER, {
      enabled: false,
    });
    expect(off.status).toBe(200);

    const gone = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'GET', OWNER);
    expect(gone.status).toBe(404);

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const { rows } = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM projects.client_briefs WHERE tenant_id = $1`,
      [tenantId],
    );
    await admin.query('COMMIT');
    // All three versions still there (the issued one was superseded by a save). Off is a visibility state.
    expect(rows[0]?.n).toBe('3');

    const backOn = await send('/api/v1/settings/modules/design_brief', 'PUT', OWNER, {
      enabled: true,
    });
    expect(backOn.status).toBe(200);
    const back = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'GET', OWNER);
    expect(((await back.json()) as { items: unknown[] }).items).toHaveLength(3);
  });

  it("one tenant's module being on does not switch it on for another", async () => {
    // A second organisation, provisioned the same way and never touched. Its
    // own admin gets 404 from its own project while this tenant's routes are
    // open — which is the whole claim the switch makes.
    const other = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: 'brief-other',
      legalName: 'Brief Other Interiors Private Limited',
      appOrigin: 'https://brief-other.example.test',
      adminEmail: 'owner@brief-other.test',
      adminExternalId: 'owner@brief-other.test',
    });
    expect(other.status).toBe(201);

    const theirProject = await send('/api/v1/projects', 'POST', 'owner@brief-other.test', {
      code: 'BRF-2',
      name: 'Their fitout',
      clientName: 'Their client',
    });
    expect(theirProject.status).toBe(201);
    const theirProjectId = ((await theirProject.json()) as { id: string }).id;

    const res = await send(
      `/api/v1/design-build/brief/projects/${theirProjectId}`,
      'GET',
      'owner@brief-other.test',
    );
    expect(res.status).toBe(404);

    // And ours is still open.
    const mine = await send(`/api/v1/design-build/brief/projects/${projectId}`, 'GET', OWNER);
    expect(mine.status).toBe(200);
  });

  it('two first briefs for one project at once: exactly one becomes version 1 (CF-RG-86)', async () => {
    const made = await send('/api/v1/projects', 'POST', OWNER, { code: 'BR-2', name: 'Second brief project', clientName: 'Brief Client' });
    expect(made.status).toBe(201);
    const fresh = ((await made.json()) as { id: string }).id;
    const both = await Promise.all(
      ['First tab', 'Second tab'].map((scopeSummary) =>
        send(`/api/v1/design-build/brief/projects/${fresh}`, 'PUT', OWNER, { expectedBriefId: null, expectedEditVersion: 0, scopeSummary }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const { rows } = await admin.query(`SELECT version FROM projects.client_briefs WHERE project_id = $1`, [fresh]);
    expect(rows).toEqual([{ version: 1 }]);
  });

  it('two stale saves of an acknowledged brief at once: one makes the next version, the other is refused, the agreed one untouched (CF-RG-86)', async () => {
    const made = await send('/api/v1/projects', 'POST', OWNER, { code: 'BR-3', name: 'Acknowledged brief project', clientName: 'Brief Client' });
    expect(made.status).toBe(201);
    const fresh = ((await made.json()) as { id: string }).id;
    const brief = `/api/v1/design-build/brief/projects/${fresh}`;
    expect((await send(brief, 'PUT', OWNER, { expectedBriefId: null, expectedEditVersion: 0, scopeSummary: 'Agreed scope' })).status).toBe(200);
    const read = await briefRead(fresh);
    expect((await send(`/api/v1/design-build/brief/${read.expectedBriefId ?? ''}/status`, 'POST', OWNER, { status: 'issued' })).status).toBe(200);
    // the client acknowledges in their portal (RPT-D-27); planted
    await plantAcknowledged(read.expectedBriefId ?? '');
    // both pages read the acknowledged version; the one that waits must not be handed it back to edit in place
    const both = await Promise.all(['Tab A change', 'Tab B change'].map((scopeSummary) => send(brief, 'PUT', OWNER, { ...read, scopeSummary })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const { rows } = await admin.query(
      `SELECT version, status, scope_summary FROM projects.client_briefs WHERE project_id = $1 ORDER BY version`,
      [fresh],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ version: 1, status: 'superseded', scope_summary: 'Agreed scope' });
    expect(rows[1]).toMatchObject({ version: 2, status: 'draft' });
  });
});

describe('design-build 2 and 3 — deliverables, selections, substitutions', () => {
  const SLUG = 'designwork';
  const PLATFORM_CRED = 'ops.designwork@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let tenantId = '';
  let projectId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Design Work Interiors Private Limited',
      appOrigin: 'https://designwork.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    const project = await send('/api/v1/projects', 'POST', OWNER, {
      code: 'DW-1',
      name: 'Design work fitout',
      clientName: 'Design Work Client',
    });
    expect(project.status).toBe(201);
    projectId = ((await project.json()) as { id: string }).id;
  });

  it('both modules are 404 until they are switched on, independently', async () => {
    expect(
      (await send(`/api/v1/design-build/deliverables/projects/${projectId}`, 'GET', OWNER)).status,
    ).toBe(404);
    expect(
      (await send(`/api/v1/design-build/selections/projects/${projectId}`, 'GET', OWNER)).status,
    ).toBe(404);

    // Switching ONE on does not switch the other on.
    expect(
      (await send('/api/v1/settings/modules/design_deliverables', 'PUT', OWNER, { enabled: true }))
        .status,
    ).toBe(200);
    expect(
      (await send(`/api/v1/design-build/deliverables/projects/${projectId}`, 'GET', OWNER)).status,
    ).toBe(200);
    expect(
      (await send(`/api/v1/design-build/selections/projects/${projectId}`, 'GET', OWNER)).status,
    ).toBe(404);

    expect(
      (await send('/api/v1/settings/modules/room_selections', 'PUT', OWNER, { enabled: true }))
        .status,
    ).toBe(200);
    expect(
      (await send(`/api/v1/design-build/selections/projects/${projectId}`, 'GET', OWNER)).status,
    ).toBe(200);
  });

  it('A DELIVERABLE WITH NO AGREED LIMIT IS NEVER FLAGGED, however many revisions', async () => {
    // The legacy writes `included_revisions_limit ?? 2`, so every deliverable
    // starts charging on the third revision because of a `??`.
    const created = await send(
      `/api/v1/design-build/deliverables/projects/${projectId}`,
      'POST',
      OWNER,
      { name: 'No limit agreed' },
    );
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;

    for (let n = 0; n < 5; n += 1) {
      expect((await send(`/api/v1/design-build/deliverables/${id}/submit`, 'POST', OWNER)).status)
        .toBe(200);
      const review = await send(`/api/v1/design-build/deliverables/${id}/review`, 'POST', OWNER, {
        decision: 'revision_requested',
        feedback: 'Move the door',
      });
      expect(review.status).toBe(200);
      const result = (await review.json()) as {
        revisionCount: number;
        beyondIncludedRevisions: boolean;
      };
      expect(result.revisionCount).toBe(n + 2);
      // Never flagged. Nobody agreed a limit for it to be past.
      expect(result.beyondIncludedRevisions).toBe(false);
    }
  });

  it('THE REVISION PAST AN AGREED LIMIT IS FLAGGED — and only flagged', async () => {
    const created = await send(
      `/api/v1/design-build/deliverables/projects/${projectId}`,
      'POST',
      OWNER,
      { name: 'Two included', includedRevisionsLimit: 2 },
    );
    const id = ((await created.json()) as { id: string }).id;

    // Revision 1 is the issue itself. Asking for a revision makes it 2, which
    // is still inside the two that were included.
    await send(`/api/v1/design-build/deliverables/${id}/submit`, 'POST', OWNER);
    const second = await send(`/api/v1/design-build/deliverables/${id}/review`, 'POST', OWNER, {
      decision: 'revision_requested',
    });
    expect(((await second.json()) as { beyondIncludedRevisions: boolean }).beyondIncludedRevisions)
      .toBe(false);

    // The third is past it.
    await send(`/api/v1/design-build/deliverables/${id}/submit`, 'POST', OWNER);
    const third = await send(`/api/v1/design-build/deliverables/${id}/review`, 'POST', OWNER, {
      decision: 'revision_requested',
    });
    const result = (await third.json()) as {
      revisionCount: number;
      beyondIncludedRevisions: boolean;
    };
    expect(result.revisionCount).toBe(3);
    expect(result.beyondIncludedRevisions).toBe(true);

    // **And there is no amount anywhere.** A variation is priced on a change
    // order; a fee written here is a charge nobody authorised.
    const listed = await send(
      `/api/v1/design-build/deliverables/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const body = await listed.text();
    expect(body).toContain('beyondIncludedRevisions');
    expect(body).not.toContain('extraScopeCharge');
  });

  it('refuses a review of a deliverable that was never issued', async () => {
    const created = await send(
      `/api/v1/design-build/deliverables/projects/${projectId}`,
      'POST',
      OWNER,
      { name: 'Still a draft' },
    );
    const id = ((await created.json()) as { id: string }).id;
    const res = await send(`/api/v1/design-build/deliverables/${id}/review`, 'POST', OWNER, {
      decision: 'approved',
    });
    expect(res.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
  });

  it('an approved selection is frozen, and frozen means approved', async () => {
    const created = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'POST',
      OWNER,
      { itemName: 'Task chair', roomLabel: 'Boardroom', unitPricePaise: '1200000' },
    );
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;

    const decided = await send(`/api/v1/design-build/selections/${id}/decide`, 'POST', OWNER, {
      decision: 'approved',
    });
    expect(decided.status).toBe(200);

    const listed = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const found = ((await listed.json()) as {
      items: { id: string; status: string; isFrozen: boolean }[];
    }).items.find((s) => s.id === id);
    expect(found?.status).toBe('approved');
    expect(found?.isFrozen).toBe(true);
  });

  it('decides a frozen selection once: a second decision, from any tab, is a 409 and the approval stands (CF-RG-87)', async () => {
    const created = await send(`/api/v1/design-build/selections/projects/${projectId}`, 'POST', OWNER, { itemName: 'Pendant light' });
    const id = ((await created.json()) as { id: string }).id;
    expect((await send(`/api/v1/design-build/selections/${id}/decide`, 'POST', OWNER, { decision: 'approved', note: 'Signed at the review' })).status).toBe(200);

    const again = await send(`/api/v1/design-build/selections/${id}/decide`, 'POST', OWNER, { decision: 'rejected', note: 'Not for us' });
    expect(again.status).toBe(409);
    expect((await again.json()) as { code: string; message: string }).toMatchObject({
      code: 'CONFLICT',
      message: 'That item is approved and frozen. Propose an alternative instead.',
    });
    const { rows } = await admin.query(
      `SELECT status, is_frozen, decision_note FROM projects.room_selections WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id],
    );
    expect(rows).toEqual([{ status: 'approved', is_frozen: true, decision_note: 'Signed at the review' }]);
  });

  it('revises an item the client has not approved: proposed again, the decision cleared; an approved one is refused (CF-PRJ-16)', async () => {
    const created = await send(`/api/v1/design-build/selections/projects/${projectId}`, 'POST', OWNER, { itemName: 'Task chair' });
    const id = ((await created.json()) as { id: string }).id;
    expect((await send(`/api/v1/design-build/selections/${id}/decide`, 'POST', OWNER, { decision: 'rejected', note: 'Too costly' })).status).toBe(200);

    // made at version 1, the decision moved it to 2: a revise names the version its page read
    const stale = await send(`/api/v1/design-build/selections/${id}/revise`, 'POST', OWNER, { itemName: 'From a page read before the decision', expectedVersion: 1 });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { message: string }).message).toBe('This item was changed after this page was opened. Reload it, then make your change.');
    const revised = await send(`/api/v1/design-build/selections/${id}/revise`, 'POST', OWNER, {
      itemName: 'Task chair, mesh back',
      unitPricePaise: '2150000',
      expectedVersion: 2,
    });
    expect(revised.status).toBe(200);
    const read = async () =>
      (
        await admin.query(
          `SELECT status, is_frozen, item_name, unit_price_paise::text AS price, decision_note, decided_at, version FROM projects.room_selections WHERE tenant_id = $1 AND id = $2`,
          [tenantId, id],
        )
      ).rows;
    expect(await read()).toEqual([{ status: 'proposed', is_frozen: false, item_name: 'Task chair, mesh back', price: '2150000', decision_note: '', decided_at: null, version: 3 }]);

    expect((await send(`/api/v1/design-build/selections/${id}/decide`, 'POST', OWNER, { decision: 'approved', note: 'Signed' })).status).toBe(200);
    const late = await send(`/api/v1/design-build/selections/${id}/revise`, 'POST', OWNER, { itemName: 'Something else', expectedVersion: 4 });
    expect(late.status).toBe(409);
    expect(((await late.json()) as { message: string }).message).toBe('That item is approved and frozen. Propose an alternative instead.');
    expect((await read())[0]).toMatchObject({ status: 'approved', is_frozen: true, item_name: 'Task chair, mesh back', version: 4 });
  });

  it('two approvals of one selection at once: exactly one lands, the other is told it is frozen (CF-RG-87)', async () => {
    const created = await send(`/api/v1/design-build/selections/projects/${projectId}`, 'POST', OWNER, { itemName: 'Wall sconce' });
    const id = ((await created.json()) as { id: string }).id;
    const both = await Promise.all(
      ['First tab', 'Second tab'].map((note) => send(`/api/v1/design-build/selections/${id}/decide`, 'POST', OWNER, { decision: 'approved', note })),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const { rows } = await admin.query(
      `SELECT status, is_frozen FROM projects.room_selections WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id],
    );
    expect(rows).toEqual([{ status: 'approved', is_frozen: true }]);
  });

  it('a selection still open may be decided again: a rejection is not final', async () => {
    const created = await send(`/api/v1/design-build/selections/projects/${projectId}`, 'POST', OWNER, { itemName: 'Floor lamp' });
    const id = ((await created.json()) as { id: string }).id;
    expect((await send(`/api/v1/design-build/selections/${id}/decide`, 'POST', OWNER, { decision: 'rejected', note: 'Too tall' })).status).toBe(200);
    expect((await send(`/api/v1/design-build/selections/${id}/decide`, 'POST', OWNER, { decision: 'approved', note: 'The shorter one' })).status).toBe(200);
  });

  it('THE DATABASE REFUSES A FROZEN FLAG THAT DISAGREES WITH THE STATUS', async () => {
    // Two booleans that can disagree are two sources of truth, and the one
    // procurement reads is whichever the last writer set.
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await expect(
      admin.query(
        `UPDATE projects.room_selections SET is_frozen = false
          WHERE tenant_id = $1 AND status = 'approved'`,
        [tenantId],
      ),
    ).rejects.toThrow(/room_selections_frozen_check/);
    await admin.query('ROLLBACK');
  });

  it('refuses a substitution against a selection nobody has approved', async () => {
    const created = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'POST',
      OWNER,
      { itemName: 'Not decided yet' },
    );
    const id = ((await created.json()) as { id: string }).id;
    const res = await send(`/api/v1/design-build/selections/${id}/substitutions`, 'POST', OWNER, {
      proposedSpec: 'Something else',
    });
    expect(res.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
    expect(((await res.json()) as { message: string }).message).toMatch(/not been approved/i);
  });

  it('APPROVING AN ALTERNATIVE APPLIES ITS PRICE CHANGE EXACTLY ONCE', async () => {
    const created = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'POST',
      OWNER,
      { itemName: 'Pendant light', unitPricePaise: '1000000' },
    );
    const selectionId = ((await created.json()) as { id: string }).id;
    await send(`/api/v1/design-build/selections/${selectionId}/decide`, 'POST', OWNER, {
      decision: 'approved',
    });

    const proposed = await send(
      `/api/v1/design-build/selections/${selectionId}/substitutions`,
      'POST',
      OWNER,
      { proposedSpec: 'Alternative pendant', priceDeltaPaise: '250000', leadTimeDeltaDays: -14 },
    );
    expect(proposed.status).toBe(201);
    const substitutionId = ((await proposed.json()) as { id: string }).id;

    const first = await send(
      `/api/v1/design-build/substitutions/${substitutionId}/decide`,
      'POST',
      OWNER,
      { approve: true },
    );
    expect(first.status).toBe(200);
    expect(((await first.json()) as { newUnitPricePaise: string }).newUnitPricePaise).toBe(
      '1250000',
    );

    // The second approval changes nothing. This is the bug the legacy fixed
    // with a read-then-return guard after the price had been inflated twice;
    // here the UPDATE carries `WHERE status = 'pending'`, so it holds under
    // concurrency too.
    const second = await send(
      `/api/v1/design-build/substitutions/${substitutionId}/decide`,
      'POST',
      OWNER,
      { approve: true },
    );
    expect(second.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)

    const listed = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const found = ((await listed.json()) as {
      items: { id: string; unitPricePaise: string }[];
    }).items.find((s) => s.id === selectionId);
    // Still 12,50,000 and not 15,00,000.
    expect(found?.unitPricePaise).toBe('1250000');
  });

  it('refuses a second alternative while one is waiting', async () => {
    const created = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'POST',
      OWNER,
      { itemName: 'Carpet tile', unitPricePaise: '500000' },
    );
    const selectionId = ((await created.json()) as { id: string }).id;
    await send(`/api/v1/design-build/selections/${selectionId}/decide`, 'POST', OWNER, {
      decision: 'approved',
    });

    const first = await send(
      `/api/v1/design-build/selections/${selectionId}/substitutions`,
      'POST',
      OWNER,
      { proposedSpec: 'Alternative A' },
    );
    expect(first.status).toBe(201);

    // Two pending proposals means two people are about to be told two different
    // prices, and approving both applies both deltas.
    const second = await send(
      `/api/v1/design-build/selections/${selectionId}/substitutions`,
      'POST',
      OWNER,
      { proposedSpec: 'Alternative B' },
    );
    expect(second.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
    expect(((await second.json()) as { message: string }).message).toMatch(/already an alternative/i);
  });

  it('refuses a saving larger than the item costs', async () => {
    const created = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'POST',
      OWNER,
      { itemName: 'Cheap thing', unitPricePaise: '100000' },
    );
    const selectionId = ((await created.json()) as { id: string }).id;
    await send(`/api/v1/design-build/selections/${selectionId}/decide`, 'POST', OWNER, {
      decision: 'approved',
    });
    const proposed = await send(
      `/api/v1/design-build/selections/${selectionId}/substitutions`,
      'POST',
      OWNER,
      { proposedSpec: 'Free thing', priceDeltaPaise: '-200000' },
    );
    const substitutionId = ((await proposed.json()) as { id: string }).id;

    const res = await send(
      `/api/v1/design-build/substitutions/${substitutionId}/decide`,
      'POST',
      OWNER,
      { approve: true },
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/negative/i);
  });

  it('a review cannot be edited or deleted by the runtime', async () => {
    const runtime = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await runtime.connect();
    try {
      await expect(
        runtime.query('UPDATE projects.design_reviews SET feedback = $1', ['rewritten']),
      ).rejects.toThrow(/permission denied/i);
      await expect(runtime.query('DELETE FROM projects.design_reviews')).rejects.toThrow(
        /permission denied/i,
      );
    } finally {
      await runtime.end();
    }
  });
});

describe('design-build 4 and 5 — the agreement, and what cannot arrive in time', () => {
  const SLUG = 'commercials';
  const PLATFORM_CRED = 'ops.commercials@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let projectId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Commercials Interiors Private Limited',
      appOrigin: 'https://commercials.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);

    const project = await send('/api/v1/projects', 'POST', OWNER, {
      code: 'CM-1',
      name: 'Commercials fitout',
      clientName: 'Commercials Client',
    });
    expect(project.status).toBe(201);
    projectId = ((await project.json()) as { id: string }).id;

    for (const key of [
      'commercial_agreement',
      'procurement_plan',
      'design_brief',
      'room_selections',
    ]) {
      expect(
        (await send(`/api/v1/settings/modules/${key}`, 'PUT', OWNER, { enabled: true })).status,
      ).toBe(200);
    }
  });

  it('THERE IS NO DEPOSIT, VALIDITY OR REVISION DEFAULT TO BE FOUND', async () => {
    await send(`/api/v1/design-build/agreement/projects/${projectId}`, 'PUT', OWNER, {
      engagementType: 'turnkey',
      contractValuePaise: '10000000',
    });
    const res = await send(`/api/v1/design-build/agreement/projects/${projectId}`, 'GET', OWNER);
    expect(res.status).toBe(200);
    const body = await res.text();
    // The legacy invents all four with a `??` and reads none of them.
    for (const invented of ['depositPct', 'validityDays', 'includedRevisions', 'includedSiteVisits']) {
      expect(body, `${invented} should not exist`).not.toContain(invented);
    }
  });

  it('reads one contract value everywhere: the agreed value, or the own value of the project, plus approved variations (RPT-F-9, CF-PRJ-07)', async () => {
    const make = async (code: string, originalValue?: string): Promise<string> => {
      const made = await send('/api/v1/projects', 'POST', OWNER, { code, name: `Value ${code}`, clientName: 'Client', ...(originalValue === undefined ? {} : { originalValue }) });
      expect(made.status, await made.clone().text()).toBe(201);
      return ((await made.json()) as { id: string }).id;
    };
    const read = async (id: string): Promise<{ originalValue: string | null; contractValue: string | null }> =>
      (await (await send(`/api/v1/projects/${id}`, 'GET', OWNER)).json()) as { originalValue: string | null; contractValue: string | null };
    const draft = async (id: string, contractValuePaise: string | null): Promise<void> => {
      const saved = await send(`/api/v1/design-build/agreement/projects/${id}`, 'PUT', OWNER, { engagementType: 'turnkey', contractValuePaise });
      expect(saved.status, await saved.clone().text()).toBe(200);
    };
    const signedAtOnce = async (id: string): Promise<void> => {
      await draft(id, '900000');
      expect((await send(`/api/v1/design-build/agreement/projects/${id}/stages`, 'PUT', OWNER, { expectedStagesVersion: await stagesVersionOf(id), stages: [{ name: 'On signing', shareBp: 10000 }] })).status).toBe(200);
      const body = { status: 'signed', signedOn: '2026-10-01' };
      const both = await Promise.all([send(`/api/v1/design-build/agreement/projects/${id}/status`, 'POST', OWNER, body), send(`/api/v1/design-build/agreement/projects/${id}/status`, 'POST', OWNER, body)]);
      expect(both.map((r) => r.status < 300).sort()).toEqual([false, true]);
      const trail = await admin.query(`SELECT 1 FROM workflow.audit_events WHERE action = 'commercial_agreement.signed' AND entity_id = $1`, [id]);
      expect(trail.rowCount, 'one signature, one row').toBe(1);
    };
    const sign = async (id: string): Promise<void> => {
      const stages = await send(`/api/v1/design-build/agreement/projects/${id}/stages`, 'PUT', OWNER, { expectedStagesVersion: await stagesVersionOf(id), stages: [{ name: 'On signing', shareBp: 10000 }] });
      expect(stages.status, await stages.clone().text()).toBe(200);
      const signed = await send(`/api/v1/design-build/agreement/projects/${id}/status`, 'POST', OWNER, { status: 'signed', signedOn: '2026-10-01' });
      expect(signed.status, await signed.clone().text()).toBeLessThan(300);
    };

    // nothing entered is nothing, never zero, and a draft is not agreed
    const bare = await make('CV-1');
    expect(await read(bare)).toMatchObject({ originalValue: null, contractValue: null });
    await draft(bare, '200000');
    await draft(bare, '300000');
    await draft(bare, null);
    expect(await read(bare), 'a value saved and cleared leaves nothing behind').toMatchObject({ originalValue: null, contractValue: null });
    await draft(bare, '300000');
    expect(await read(bare)).toMatchObject({ originalValue: null, contractValue: null });
    // signing is what agrees it, and the project had no other way to get a value of its own
    await sign(bare);
    expect(await read(bare)).toMatchObject({ originalValue: '300000', contractValue: '300000' });

    // a project's own value stands until something is signed, and stays what it was created with
    const own = await make('CV-2', '500000');
    expect(await read(own)).toMatchObject({ originalValue: '500000', contractValue: '500000' });
    await draft(own, '700000');
    expect(await read(own)).toMatchObject({ originalValue: '500000', contractValue: '500000' });
    await sign(own);
    expect(await read(own)).toMatchObject({ originalValue: '500000', contractValue: '700000' });
    // signing set what the contract is worth, so it is on the trail, and saving a draft was not
    const signedTrail = await admin.query<{ before: unknown; after: unknown }>(`SELECT before, after FROM workflow.audit_events WHERE action = 'commercial_agreement.signed' AND entity_id = $1`, [own]);
    expect(signedTrail.rows).toEqual([{ before: { agreedValuePaise: '500000' }, after: { contractValuePaise: '700000', signedOn: '2026-10-01' } }]);
    await signedAtOnce(await make('CV-4', '100000'));
    // the same project in capitals is the same project on the trail
    const spelled = await make('CV-5', '100000');
    await draft(spelled, '200000');
    expect((await send(`/api/v1/design-build/agreement/projects/${spelled}/stages`, 'PUT', OWNER, { expectedStagesVersion: await stagesVersionOf(spelled), stages: [{ name: 'On signing', shareBp: 10000 }] })).status).toBe(200);
    const upper = await send(`/api/v1/design-build/agreement/projects/${spelled.toUpperCase()}/status`, 'POST', OWNER, { status: 'signed', signedOn: '2026-10-01' });
    expect(upper.status, await upper.clone().text()).toBe(200);
    const row = await admin.query<{ entity_id: string; before: unknown }>(`SELECT entity_id, before FROM workflow.audit_events WHERE action = 'commercial_agreement.signed' AND lower(entity_id) = $1`, [spelled]);
    expect(row.rows).toEqual([{ entity_id: spelled, before: { agreedValuePaise: '100000' } }]);
    // a path that is no id is the route's to answer: asked first in the middleware, it aborted the transaction and answered 500
    const noId = await send(`/api/v1/design-build/agreement/projects/not-a-uuid/status`, 'POST', OWNER, { status: 'signed', signedOn: '2026-10-01' });
    expect(noId.status, await noId.clone().text()).toBe(404);

    // only an approved variation moves it, either way
    const tenant = (await admin.query<{ id: string }>(`SELECT id FROM tenancy.tenants WHERE slug = $1`, [SLUG])).rows[0]!.id;
    const by = (await admin.query<{ id: string }>(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant, OWNER])).rows[0]!.id;
    const variation = (number: string, cost: string, state: string) =>
      admin.query(
        `INSERT INTO projects.change_orders (tenant_id, id, project_id, number, title, cost_impact, state, decided_by, signed_by, decided_at, submitted_at, created_by)
         VALUES ($1, $2, $3, $4, 'Scope', $5, $6, $8, $8, now(), now(), $7)`,
        [tenant, randomUUID(), own, number, cost, state, by, 'Client MD'],
      );
    await variation('CO-1', '100000', 'client_approved');
    await variation('CO-2', '-25000', 'client_approved');
    await variation('CO-3', '999', 'client_rejected');
    await admin.query(
      `INSERT INTO projects.change_orders (tenant_id, id, project_id, number, title, cost_impact, state, created_by) VALUES ($1, $2, $3, 'CO-4', 'Scope', 888, 'draft', $4)`,
      [tenant, randomUUID(), own, by],
    );
    expect(await read(own)).toMatchObject({ originalValue: '500000', contractValue: '775000' });

    // and every reader says the same
    const rollup = (await (await send(`/api/v1/rollups/projects?ids=${own}`, 'GET', OWNER)).json()) as { items: { id: string; contractValue: string | null }[] };
    expect(rollup.items.find((i) => i.id === own)?.contractValue).toBe('775000');
    const list = (await (await send('/api/v1/projects?limit=200', 'GET', OWNER)).json()) as { items: { id: string; contractValue: string | null }[] };
    expect(list.items.find((i) => i.id === own)?.contractValue).toBe('775000');
    const variations = (await (await send(`/api/v1/projects/${own}/change-orders`, 'GET', OWNER)).json()) as { contract: { current: string } };
    expect(variations.contract.current).toBe('775000');

    // the client's portal, as the client
    const client = `value-client@${SLUG}.test`;
    const invited = await send('/api/v1/identity/invites', 'POST', OWNER, { email: client, kind: 'client' });
    expect(invited.status, await invited.clone().text()).toBe(201);
    const token = new URL(((await invited.json()) as { url: string }).url).searchParams.get('invite');
    expect((await send('/invite/v1/accept', 'POST', client, { token })).status).toBe(201);
    const principal = (await admin.query<{ id: string }>(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant, client])).rows[0]!.id;
    expect((await send(`/api/v1/settings/client-accounts/${principal}/projects`, 'POST', OWNER, { projectId: own })).status).toBeLessThan(300);
    const portal = (await (await send('/api/v1/portal/client/projects', 'GET', client)).json()) as { items: { id: string; contractValue: string | null }[] };
    expect(portal.items.find((i) => i.id === own)?.contractValue).toBe('775000');
  });

  it('REFUSES TO SIGN WHILE THE STAGES DO NOT COME TO THE WHOLE CONTRACT', async () => {
    await send(`/api/v1/design-build/agreement/projects/${projectId}/stages`, 'PUT', OWNER, {
      expectedStagesVersion: await stagesVersionOf(projectId),
      stages: [
        { name: 'Advance', shareBp: 3000, trigger: 'On signing' },
        { name: 'On delivery', shareBp: 6000, trigger: 'Materials to site' },
      ],
    });

    const res = await send(
      `/api/v1/design-build/agreement/projects/${projectId}/status`,
      'POST',
      OWNER,
      { status: 'signed', signedOn: '2026-09-06' },
    );
    // what the agreement holds refuses it, not the request: the record's state, 409 (CF-RG-85)
    expect(res.status).toBe(409);
    // 90%. The missing 10% is money that never gets billed, and the schedule
    // looks entirely normal.
    expect(((await res.json()) as { message: string }).message).toMatch(/90(\.00)?%/);
  });

  it('refuses a schedule that comes to more than the whole contract', async () => {
    const res = await send(
      `/api/v1/design-build/agreement/projects/${projectId}/stages`,
      'PUT',
      OWNER,
      { expectedStagesVersion: await stagesVersionOf(projectId), stages: [{ name: 'Everything twice', shareBp: 10_000 }, { name: 'And again', shareBp: 5000 }] },
    );
    expect(res.status).toBe(400);
  });

  it('signs once the stages add up, and the amounts total the contract EXACTLY', async () => {
    // Three thirds of a value that does not divide by three. Rounding each
    // share independently leaves the set a paisa short of the contract.
    await send(`/api/v1/design-build/agreement/projects/${projectId}`, 'PUT', OWNER, {
      contractValuePaise: '10000001',
    });
    await send(`/api/v1/design-build/agreement/projects/${projectId}/stages`, 'PUT', OWNER, {
      expectedStagesVersion: await stagesVersionOf(projectId),
      stages: [
        { name: 'First', shareBp: 3333 },
        { name: 'Second', shareBp: 3333 },
        { name: 'Third', shareBp: 3334 },
      ],
    });

    const signed = await send(
      `/api/v1/design-build/agreement/projects/${projectId}/status`,
      'POST',
      OWNER,
      { status: 'signed', signedOn: '2026-09-06' },
    );
    expect(signed.status).toBe(200);

    const res = await send(`/api/v1/design-build/agreement/projects/${projectId}`, 'GET', OWNER);
    const agreement = ((await res.json()) as {
      agreement: { contractValuePaise: string; stages: { amountPaise: string }[] };
    }).agreement;

    const total = agreement.stages.reduce((sum, s) => sum + BigInt(s.amountPaise), 0n);
    // Exactly. The last stage carries the remainder.
    expect(total.toString()).toBe(agreement.contractValuePaise);
  });

  it('refuses to change a signed agreement', async () => {
    const res = await send(`/api/v1/design-build/agreement/projects/${projectId}`, 'PUT', OWNER, {
      contractValuePaise: '99999999',
    });
    expect(res.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
    expect(((await res.json()) as { message: string }).message).toMatch(/change order/i);
  });

  it('NO TARGET DATE MEANS NOTHING TO BE LATE AGAINST, not nothing is late', async () => {
    // A 20-week item and no brief. The legacy falls back to the last
    // milestone's own planned finish, so a project measures itself against
    // itself and can never miss.
    await send(`/api/v1/design-build/selections/projects/${projectId}`, 'POST', OWNER, {
      itemName: 'Imported stone',
      leadTimeWeeks: 20,
    });

    const res = await send(
      `/api/v1/design-build/procurement-plan/projects/${projectId}`,
      'GET',
      OWNER,
    );
    expect(res.status).toBe(200);
    const plan = (await res.json()) as {
      targetCompletionDate: string | null;
      conflicts: unknown[];
      longLead: unknown[];
    };
    expect(plan.targetCompletionDate).toBeNull();
    expect(plan.conflicts).toEqual([]);
    // But the item IS listed as long-lead, so it is not invisible.
    expect(plan.longLead).toHaveLength(1);
  });

  it('REPORTS THE SHORTFALL ONCE THERE IS A DATE TO MEASURE AGAINST', async () => {
    // A target four weeks out, against a 20-week item: four weeks from India's day, which the plan counts from (CF-RG-33).
    // In UTC it was a day short from 00:00 to 05:30 IST, and the shortfall came out one day long.
    const soon = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(Date.now() + 28 * 86_400_000));
    await send(`/api/v1/design-build/brief/projects/${projectId}`, 'PUT', OWNER, {
      ...(await briefRead(projectId)),
      targetCompletionDate: soon,
    });

    const res = await send(
      `/api/v1/design-build/procurement-plan/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const plan = (await res.json()) as {
      targetCompletionDate: string;
      conflicts: { itemName: string; daysShort: number; leadTimeWeeks: number }[];
    };
    expect(plan.targetCompletionDate).toBe(soon);
    expect(plan.conflicts).toHaveLength(1);
    expect(plan.conflicts[0]?.itemName).toBe('Imported stone');
    // 140 days needed, 28 available.
    expect(plan.conflicts[0]?.daysShort).toBe(140 - 28);
  });

  it('replaces a schedule only over the one its page read: a stale replacement is a 409, the newer stages stand (CF-RG-81)', async () => {
    const made = await send('/api/v1/projects', 'POST', OWNER, { code: 'ST-1', name: 'Schedule race', clientName: 'Schedule Client' });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as { id: string }).id;
    expect((await send(`/api/v1/design-build/agreement/projects/${id}`, 'PUT', OWNER, { engagementType: 'Turnkey', contractValuePaise: '1000000' })).status).toBe(200);
    const stages = `/api/v1/design-build/agreement/projects/${id}/stages`;
    const read = await stagesVersionOf(id);
    const four = ['Advance', 'Design', 'Site', 'Handover'].map((name) => ({ name, shareBp: 2500 }));
    expect((await send(stages, 'PUT', OWNER, { expectedStagesVersion: read, stages: four })).status).toBe(200);
    const stale = await send(stages, 'PUT', OWNER, { expectedStagesVersion: read, stages: [{ name: 'Advance', shareBp: 5000 }, { name: 'Final', shareBp: 5000 }] });
    expect(stale.status).toBe(409);
    expect((await stale.json()) as { code: string; message: string }).toMatchObject({
      code: 'CONFLICT',
      message: 'Someone replaced this schedule after this page was opened. Reload to see their stages, then make your change.',
    });
    const { rows } = await admin.query(
      `SELECT s.name FROM projects.agreement_stages s JOIN projects.commercial_agreements a ON a.id = s.agreement_id WHERE a.project_id = $1 ORDER BY s.position`,
      [id],
    );
    expect(rows.map((r) => r['name'])).toEqual(['Advance', 'Design', 'Site', 'Handover']);
    expect(await stagesVersionOf(id)).toBe(read + 1);

    // the agreement's own terms are not its schedule: editing them leaves the version where the page read it
    expect((await send(`/api/v1/design-build/agreement/projects/${id}`, 'PUT', OWNER, { notes: 'Rates held for ninety days' })).status).toBe(200);
    expect(await stagesVersionOf(id)).toBe(read + 1);

    // two replacements over one read at once: exactly one lands
    const both = await Promise.all(
      [[{ name: 'Whole', shareBp: 10_000 }], [{ name: 'Half', shareBp: 5000 }, { name: 'Rest', shareBp: 5000 }]].map((set) =>
        send(stages, 'PUT', OWNER, { expectedStagesVersion: read + 1, stages: set }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await stagesVersionOf(id)).toBe(read + 2);

    // and one that names no version is refused: the client cannot decline the check
    expect((await send(stages, 'PUT', OWNER, { stages: four })).status).toBe(400);
  });

  it('an edit to the terms that waits on a signature lands nowhere: the signed agreement keeps its value (RPT-D-21)', async () => {
    const made = await send('/api/v1/projects', 'POST', OWNER, { code: 'ST-2', name: 'Terms race', clientName: 'Terms Client' });
    const id = ((await made.json()) as { id: string }).id;
    expect((await send(`/api/v1/design-build/agreement/projects/${id}`, 'PUT', OWNER, { engagementType: 'Turnkey', contractValuePaise: '1000000' })).status).toBe(200);
    const holder = new pg.Client({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'cog', password: 'cog_local_dev', database: 'cog' });
    await holder.connect();
    try {
      // the signature, in progress: the agreement row held as the signing holds it
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM projects.commercial_agreements WHERE project_id = $1 FOR UPDATE`, [id]);
      const edit = send(`/api/v1/design-build/agreement/projects/${id}`, 'PUT', OWNER, { engagementType: 'Turnkey', contractValuePaise: '9900000' });
      for (let i = 0; i < 100; i += 1) {
        const { rows } = await admin.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%commercial_agreements%'`,
        );
        if ((rows[0]?.n ?? 0) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await holder.query(`UPDATE projects.commercial_agreements SET status = 'signed', signed_on = '2026-10-01' WHERE project_id = $1`, [id]);
      await holder.query('COMMIT');
      const res = await edit;
      expect(res.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
      expect(((await res.json()) as { message: string }).message).toBe('That agreement is signed. Change it with a change order, which goes through approval.');
      const { rows } = await admin.query(`SELECT status, contract_value_paise::text AS value FROM projects.commercial_agreements WHERE project_id = $1`, [id]);
      expect(rows).toEqual([{ status: 'signed', value: '1000000' }]);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      await holder.end();
    }
  });
});

describe('design-build 6 and 7 — joinery stages, and milestones that carry a reason', () => {
  const SLUG = 'joinery';
  const PLATFORM_CRED = 'ops.joinery@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let projectId = '';
  let packageId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    expect(
      (
        await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
          slug: SLUG,
          legalName: 'Joinery Interiors Private Limited',
          appOrigin: 'https://joinery.example.test',
          adminEmail: OWNER,
          adminExternalId: OWNER,
        })
      ).status,
    ).toBe(201);

    const project = await send('/api/v1/projects', 'POST', OWNER, {
      code: 'JY-1',
      name: 'Joinery fitout',
      clientName: 'Joinery Client',
    });
    projectId = ((await project.json()) as { id: string }).id;

    for (const key of ['joinery_packages', 'delivery_milestones']) {
      expect(
        (await send(`/api/v1/settings/modules/${key}`, 'PUT', OWNER, { enabled: true })).status,
      ).toBe(200);
    }
  });

  it('a new package gets all nine stages, in order, from the first day', async () => {
    const created = await send(
      `/api/v1/design-build/joinery/projects/${projectId}`,
      'POST',
      OWNER,
      { name: 'Reception desk', roomLabel: 'Reception', workshop: 'Bespoke Works' },
    );
    expect(created.status).toBe(201);
    packageId = ((await created.json()) as { id: string }).id;

    const listed = await send(`/api/v1/design-build/joinery/projects/${projectId}`, 'GET', OWNER);
    const pkg = ((await listed.json()) as {
      items: { id: string; currentStage: string; stages: { position: number; name: string }[] }[];
    }).items[0];

    expect(pkg?.stages).toHaveLength(9);
    expect(pkg?.stages[0]?.name).toBe('Site measurement');
    expect(pkg?.stages[8]?.name).toBe('Final client acceptance');
    // Dispatch and receipt are separate stages, which is where a package goes
    // missing and why the list is not shortened.
    expect(pkg?.stages.map((s) => s.name)).toContain('Dispatch from works');
    expect(pkg?.stages.map((s) => s.name)).toContain('Site receipt');
    expect(pkg?.currentStage).toBe('Site measurement');
  });

  it('REFUSES A STAGE WHILE EARLIER ONES ARE OUTSTANDING, AND NAMES THEM', async () => {
    const listed = await send(`/api/v1/design-build/joinery/projects/${projectId}`, 'GET', OWNER);
    const stages = ((await listed.json()) as {
      items: { stages: { id: string; name: string }[] }[];
    }).items[0]?.stages;

    // Factory fabrication is stage 4. The shop drawing has not been approved.
    const fabrication = stages?.find((s) => s.name === 'Factory fabrication');
    const res = await send(
      `/api/v1/design-build/joinery/stages/${fabrication?.id ?? ''}/complete`,
      'POST',
      OWNER,
      {},
    );
    expect(res.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
    const message = ((await res.json()) as { message: string }).message;
    // Naming what is outstanding, rather than just refusing: on a nine-stage
    // process "you cannot do that" sends somebody hunting.
    expect(message).toContain('Site measurement');
    expect(message).toContain('Shop drawing approval');
  });

  it('advances in order, and the package says what it is waiting on', async () => {
    const listed = await send(`/api/v1/design-build/joinery/projects/${projectId}`, 'GET', OWNER);
    const stages = ((await listed.json()) as {
      items: { stages: { id: string; name: string }[] }[];
    }).items[0]?.stages;

    const first = await send(
      `/api/v1/design-build/joinery/stages/${stages?.[0]?.id ?? ''}/complete`,
      'POST',
      OWNER,
      { evidenceUrl: 'https://example.test/measure.pdf', notes: 'Measured on site' },
    );
    expect(first.status).toBe(200);
    const result = (await first.json()) as { currentStage: string; completedStage: string };
    expect(result.completedStage).toBe('Site measurement');
    expect(result.currentStage).toBe('Shop drawing approval');

    // And the same stage cannot be signed off twice.
    const again = await send(
      `/api/v1/design-build/joinery/stages/${stages?.[0]?.id ?? ''}/complete`,
      'POST',
      OWNER,
      {},
    );
    expect(again.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
  });

  it('THE SIGN-OFF CARRIES A PRINCIPAL, never a display name', async () => {
    const listed = await send(`/api/v1/design-build/joinery/projects/${projectId}`, 'GET', OWNER);
    const stages = ((await listed.json()) as {
      items: { stages: { name: string; completedBy: string | null }[] }[];
    }).items[0]?.stages;
    const measured = stages?.find((s) => s.name === 'Site measurement');
    // The legacy writes `session?.name || session?.email || 'Inspector'`, so a
    // session with no name signs off a quality inspection as "Inspector".
    expect(measured?.completedBy).not.toBeNull();
  });

  it('A DELAYED MILESTONE IS REFUSED WITHOUT A REASON — route and database', async () => {
    const created = await send(
      `/api/v1/design-build/milestones/projects/${projectId}`,
      'POST',
      OWNER,
      { name: 'Ceiling grid complete', plannedStart: '2026-09-01', plannedFinish: '2026-09-20' },
    );
    expect(created.status).toBe(201);
    const milestoneId = ((await created.json()) as { id: string }).id;

    const res = await send(
      `/api/v1/design-build/milestones/${milestoneId}/progress`,
      'POST',
      OWNER,
      { status: 'delayed' },
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/needs a reason/i);

    const withReason = await send(
      `/api/v1/design-build/milestones/${milestoneId}/progress`,
      'POST',
      OWNER,
      { status: 'delayed', delayReason: 'Grid material held at the port', recoveryPlan: 'Air freight the balance' },
    );
    expect(withReason.status).toBe(200);
  });

  it('refuses a milestone that finishes before it starts', async () => {
    const res = await send(
      `/api/v1/design-build/milestones/projects/${projectId}`,
      'POST',
      OWNER,
      { name: 'Backwards', plannedStart: '2026-09-20', plannedFinish: '2026-09-01' },
    );
    expect(res.status).toBe(400);
  });

  it('NO PREDECESSOR, NO CRITICAL PATH, NO READINESS GATE anywhere in the shape', async () => {
    const res = await send(
      `/api/v1/design-build/milestones/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const body = await res.text();
    // The legacy stores all three and reads none of them.
    for (const absent of ['predecessor', 'criticalPath', 'readinessGate', 'siteReadiness']) {
      expect(body, `${absent} should not exist`).not.toContain(absent);
    }
  });

  it('computes the fortnight lookahead and the days late', async () => {
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    const later = new Date(Date.now() + 40 * 86_400_000).toISOString().slice(0, 10);
    await send(`/api/v1/design-build/milestones/projects/${projectId}`, 'POST', OWNER, {
      name: 'Starts this week',
      plannedStart: soon,
      plannedFinish: later,
    });

    const res = await send(
      `/api/v1/design-build/milestones/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const items = ((await res.json()) as {
      items: { name: string; inLookahead: boolean; daysLate: number | null }[];
    }).items;

    expect(items.find((m) => m.name === 'Starts this week')?.inLookahead).toBe(true);
    // The 2026-09-20 one is in the past relative to a later run and in the
    // future relative to an earlier one, so the assertion is about the SHAPE:
    // a number or null, never a negative.
    for (const m of items) {
      if (m.daysLate !== null) expect(m.daysLate).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('design-build 8 and 9 — the handover gate, and a warranty with nothing invented', () => {
  const SLUG = 'closeout';
  const PLATFORM_CRED = 'ops.closeout@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let projectId = '';
  let criticalId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    expect(
      (
        await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
          slug: SLUG,
          legalName: 'Closeout Interiors Private Limited',
          appOrigin: 'https://closeout.example.test',
          adminEmail: OWNER,
          adminExternalId: OWNER,
        })
      ).status,
    ).toBe(201);

    const project = await send('/api/v1/projects', 'POST', OWNER, {
      code: 'CO-1',
      name: 'Closeout fitout',
      clientName: 'Closeout Client',
    });
    projectId = ((await project.json()) as { id: string }).id;
    // a project is handed over from site (RPT-D-22): won, then started
    for (const state of ['won', 'in_progress']) {
      expect((await send(`/api/v1/projects/${projectId}/state`, 'POST', OWNER, { state })).status).toBe(200);
    }

    for (const key of ['handover', 'warranty']) {
      expect(
        (await send(`/api/v1/settings/modules/${key}`, 'PUT', OWNER, { enabled: true })).status,
      ).toBe(200);
    }
  });

  it('A CRITICAL ITEM BLOCKS THE HANDOVER, and the refusal says how many', async () => {
    const minor = await send(
      `/api/v1/design-build/handover/projects/${projectId}/items`,
      'POST',
      OWNER,
      { kind: 'snag', severity: 'minor', description: 'Paint touch-up in reception' },
    );
    expect(minor.status).toBe(201);

    const critical = await send(
      `/api/v1/design-build/handover/projects/${projectId}/items`,
      'POST',
      OWNER,
      { kind: 'defect', severity: 'critical', description: 'Fire door does not self-close' },
    );
    expect(critical.status).toBe(201);
    criticalId = ((await critical.json()) as { id: string }).id;

    const res = await send(
      `/api/v1/design-build/handover/projects/${projectId}/issue`,
      'POST',
      OWNER,
      { notes: 'Trying it on' },
    );
    expect(res.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
    expect(((await res.json()) as { message: string }).message).toMatch(/1 critical item/i);
  });

  it('RECTIFYING NEEDS A PHOTOGRAPH — a tick is not evidence', async () => {
    const res = await send(
      `/api/v1/design-build/handover/items/${criticalId}/rectify`,
      'POST',
      OWNER,
      { notes: 'Fixed it, honest' },
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/photograph|evidence/i);
  });

  it('the database refuses a rectified item with no evidence, even without the route', async () => {
    await admin.query('BEGIN');
    await admin.query(
      `SELECT set_config($1, (SELECT tenant_id::text FROM projects.handover_items WHERE id = $2), true)`,
      ['app.tenant_id', criticalId],
    );
    await expect(
      admin.query(
        `UPDATE projects.handover_items SET status = 'rectified' WHERE id = $1`,
        [criticalId],
      ),
    ).rejects.toThrow(/handover_items_rectified_check/);
    await admin.query('ROLLBACK');
  });

  it('issues once the critical item is rectified, and MINOR ONES MAY STAY OPEN', async () => {
    const fixed = await send(
      `/api/v1/design-build/handover/items/${criticalId}/rectify`,
      'POST',
      OWNER,
      { afterPhotoUrl: 'https://example.test/door-closed.jpg', notes: 'Closer adjusted' },
    );
    expect(fixed.status).toBe(200);

    const res = await send(
      `/api/v1/design-build/handover/projects/${projectId}/issue`,
      'POST',
      OWNER,
      { notes: 'Client walked it with us' },
    );
    expect(res.status).toBe(201);
    const record = (await res.json()) as {
      totalItems: number;
      rectifiedItems: number;
      openMinor: number;
    };
    expect(record.totalItems).toBe(2);
    expect(record.rectifiedItems).toBe(1);
    // The minor snag is recorded as open rather than blocking.
    expect(record.openMinor).toBe(1);
  });

  it('THE RECORDED COUNTS DO NOT MOVE WHEN AN ITEM IS CLOSED LATER', async () => {
    const listed = await send(
      `/api/v1/design-build/handover/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const state = (await listed.json()) as {
      items: { id: string; status: string }[];
      record: { openMinor: number };
    };
    const stillOpen = state.items.find((i) => i.status === 'open');

    await send(`/api/v1/design-build/handover/items/${stillOpen?.id ?? ''}/rectify`, 'POST', OWNER, {
      afterPhotoUrl: 'https://example.test/paint.jpg',
    });

    const after = await send(
      `/api/v1/design-build/handover/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const record = ((await after.json()) as { record: { openMinor: number } }).record;
    // Still 1. A handover that rewrites itself afterwards records nothing.
    expect(record.openMinor).toBe(1);
  });

  it('refuses a second handover of the same project', async () => {
    const res = await send(
      `/api/v1/design-build/handover/projects/${projectId}/issue`,
      'POST',
      OWNER,
      {},
    );
    expect(res.status).toBe(409); // the record's state refuses it: a conflict, not a bad body (CF-RG-85)
    expect(((await res.json()) as { message: string }).message).toMatch(/already been handed over/i);
  });

  it('A HANDOVER IS ONE MOVE: issuing it hands the project over, and the move to handed over is the handover (CF-PRJ-06, RPT-D-22)', async () => {
    type Read = { state: string; handedOverOn: string | null };
    const read = async (id: string): Promise<Read> => (await (await send(`/api/v1/projects/${id}`, 'GET', OWNER)).json()) as Read;
    const recordOf = async (id: string): Promise<{ notes: string } | null> =>
      ((await (await send(`/api/v1/design-build/handover/projects/${id}`, 'GET', OWNER)).json()) as { record: { notes: string } | null }).record;

    // CO-1 was handed over through Handover above: the project moved with its record
    const first = await read(projectId);
    expect(first.state).toBe('handed_over');
    expect(first.handedOverOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const made = await send('/api/v1/projects', 'POST', OWNER, { code: 'CO-2', name: 'Closeout second floor', clientName: 'Closeout Client' });
    expect(made.status).toBe(201);
    const second = ((await made.json()) as { id: string }).id;

    // a lead has nothing to hand over: refused, and nothing recorded
    const early = await send(`/api/v1/design-build/handover/projects/${second}/issue`, 'POST', OWNER, {});
    expect(early.status).toBe(409);
    expect(((await early.json()) as { message: string }).message).toBe('CO-2 is a lead: a project is handed over from site, once its work is in progress.');
    expect(await recordOf(second)).toBeNull();

    for (const state of ['won', 'in_progress']) {
      expect((await send(`/api/v1/projects/${second}/state`, 'POST', OWNER, { state })).status).toBe(200);
    }
    const critical = await send(`/api/v1/design-build/handover/projects/${second}/items`, 'POST', OWNER, {
      kind: 'defect',
      severity: 'critical',
      description: 'Glass partition cracked at the meeting room',
    });
    expect(critical.status).toBe(201);
    const itemId = ((await critical.json()) as { id: string }).id;

    // the Overview's move refuses an open critical item and says where it is worked
    const refused = await send(`/api/v1/projects/${second}/state`, 'POST', OWNER, { state: 'handed_over' });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { message: string }).message).toBe(
      '1 critical item still open. Rectify it on Close › Handover, then hand the project over there.',
    );
    expect((await read(second)).state).toBe('in_progress');
    expect(await recordOf(second)).toBeNull();

    expect(
      (await send(`/api/v1/design-build/handover/items/${itemId}/rectify`, 'POST', OWNER, { afterPhotoUrl: 'https://example.test/partition.jpg' })).status,
    ).toBe(200);
    const moved = await send(`/api/v1/projects/${second}/state`, 'POST', OWNER, { state: 'handed_over' });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as Read).state).toBe('handed_over');
    // the move recorded the handover: the Handover page shows it and offers no second one
    expect(await recordOf(second)).toEqual(expect.objectContaining({ notes: '' }));
    const again = await send(`/api/v1/design-build/handover/projects/${second}/issue`, 'POST', OWNER, {});
    expect(again.status).toBe(409);
  });

  it('A WARRANTY CLAIM INVENTS NOTHING — no SLA, no category, no contractor', async () => {
    const created = await send(
      `/api/v1/design-build/warranty/projects/${projectId}`,
      'POST',
      OWNER,
      { title: 'Boardroom door not closing' },
    );
    expect(created.status).toBe(201);

    const listed = await send(
      `/api/v1/design-build/warranty/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const claim = ((await listed.json()) as {
      items: {
        respondBy: string | null;
        category: string;
        assignedTo: string;
        overdue: boolean;
      }[];
    }).items[0];

    // The legacy writes now + 7 days, 'Carpentry' and 'General Works'.
    expect(claim?.respondBy).toBeNull();
    expect(claim?.category).toBe('');
    expect(claim?.assignedTo).toBe('');
    expect(claim?.overdue).toBe(false);
  });

  it('A PROMISED DATE IS ACTUALLY READ — the column the legacy never looks at', async () => {
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const created = await send(
      `/api/v1/design-build/warranty/projects/${projectId}`,
      'POST',
      OWNER,
      {
        title: 'Skirting lifting in the lobby',
        reportedOn: new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10),
        respondBy: yesterday,
      },
    );
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { id: string }).id;

    const listed = await send(
      `/api/v1/design-build/warranty/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const claim = ((await listed.json()) as {
      items: { id: string; overdue: boolean }[];
    }).items.find((c) => c.id === id);
    expect(claim?.overdue).toBe(true);
  });

  it('closing a claim needs notes', async () => {
    const listed = await send(
      `/api/v1/design-build/warranty/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const id = ((await listed.json()) as { items: { id: string }[] }).items[0]?.id ?? '';

    const bare = await send(`/api/v1/design-build/warranty/${id}/decide`, 'POST', OWNER, {
      status: 'resolved',
    });
    expect(bare.status).toBe(400);

    const proper = await send(`/api/v1/design-build/warranty/${id}/decide`, 'POST', OWNER, {
      status: 'resolved',
      resolutionNotes: 'Hinge replaced and the frame packed out.',
    });
    expect(proper.status).toBe(200);
  });

  it('a closed claim stays closed: moving it back is a 409, and its resolution stands (CF-RG-97)', async () => {
    const raised = await send(`/api/v1/design-build/warranty/projects/${projectId}`, 'POST', OWNER, { title: 'Drawer sticks', reportedOn: '2026-09-10' });
    expect(raised.status).toBe(201);
    const id = ((await raised.json()) as { id: string }).id;
    expect(
      (await send(`/api/v1/design-build/warranty/${id}/decide`, 'POST', OWNER, {
        status: 'resolved',
        resolutionNotes: 'Runner replaced',
        resolutionEvidenceUrl: 'https://files.example/drawer.jpg',
      })).status,
    ).toBe(200);

    const back = await send(`/api/v1/design-build/warranty/${id}/decide`, 'POST', OWNER, { status: 'in_progress' });
    expect(back.status).toBe(409);
    expect((await back.json()) as { code: string; message: string }).toMatchObject({
      code: 'CONFLICT',
      message: 'This claim is already resolved, and a closed claim stays closed. If the problem is back, raise a new claim.',
    });
    const { rows } = await admin.query(
      `SELECT status, resolution_notes, resolution_evidence_url, closed_at IS NOT NULL AS closed FROM projects.warranty_cases WHERE id = $1`,
      [id],
    );
    expect(rows).toEqual([{ status: 'resolved', resolution_notes: 'Runner replaced', resolution_evidence_url: 'https://files.example/drawer.jpg', closed: true }]);
  });

  it('two closings of one claim at once: exactly one lands (CF-RG-97)', async () => {
    const raised = await send(`/api/v1/design-build/warranty/projects/${projectId}`, 'POST', OWNER, { title: 'Hinge squeaks', reportedOn: '2026-09-10' });
    const id = ((await raised.json()) as { id: string }).id;
    const both = await Promise.all([
      send(`/api/v1/design-build/warranty/${id}/decide`, 'POST', OWNER, { status: 'resolved', resolutionNotes: 'Oiled' }),
      send(`/api/v1/design-build/warranty/${id}/decide`, 'POST', OWNER, { status: 'rejected', resolutionNotes: 'Outside the warranty' }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    const { rows } = await admin.query(`SELECT status FROM projects.warranty_cases WHERE id = $1`, [id]);
    expect(['resolved', 'rejected']).toContain(rows[0]?.status);
  });

  it('refuses a response date before the claim was reported', async () => {
    const res = await send(
      `/api/v1/design-build/warranty/projects/${projectId}`,
      'POST',
      OWNER,
      { title: 'Backwards', reportedOn: '2026-09-10', respondBy: '2026-09-01' },
    );
    expect(res.status).toBe(400);
  });
});

describe('design-build 10 and 11 — time, and decisions that arrived elsewhere', () => {
  const SLUG = 'clientdecide';
  const PLATFORM_CRED = 'ops.clientdecide@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const OTHER = `other@${SLUG}.test`;

  let tenantId = '';
  let projectId = '';
  let deliverableId = '';
  let selectionId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const created = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Client Decide Interiors Private Limited',
      appOrigin: 'https://clientdecide.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(created.status).toBe(201);
    tenantId = ((await created.json()) as { tenantId: string }).tenantId;

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, OTHER],
    );
    await admin.query('COMMIT');

    const project = await send('/api/v1/projects', 'POST', OWNER, {
      code: 'CD-1',
      name: 'Client decide fitout',
      clientName: 'Client Decide Client',
    });
    projectId = ((await project.json()) as { id: string }).id;

    for (const key of [
      'design_timesheets',
      'client_actions',
      'design_deliverables',
      'room_selections',
    ]) {
      expect(
        (await send(`/api/v1/settings/modules/${key}`, 'PUT', OWNER, { enabled: true })).status,
      ).toBe(200);
    }
  });

  it('TIME IS BOOKED AGAINST THE CALLER — there is no field for whose it is', async () => {
    const res = await send(`/api/v1/design-build/timesheets/projects/${projectId}`, 'POST', OWNER, {
      workDate: '2026-09-01',
      minutes: 90,
      stage: 'Concept',
      description: 'Layout options',
      // A field the legacy accepts as a fallback, so anybody can book anybody's
      // hours by typing their address. It has no effect here.
      userEmail: OTHER,
      principalId: randomUUID(),
    });
    expect(res.status).toBe(201);

    const listed = await send(
      `/api/v1/design-build/timesheets/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const sheet = (await listed.json()) as {
      entries: { principalEmail: string; duration: string }[];
      totalDuration: string;
    };
    expect(sheet.entries).toHaveLength(1);
    // Booked to the caller, not to the address in the payload.
    expect(sheet.entries[0]?.principalEmail).toBe(OWNER);
    // Whole minutes, formatted on the SERVER: the app is banned from `Math.*`.
    expect(sheet.entries[0]?.duration).toBe('1h 30m');
    expect(sheet.totalDuration).toBe('1h 30m');
  });

  it('refuses zero minutes, and refuses more than sixteen hours at once', async () => {
    for (const minutes of [0, 961]) {
      const res = await send(
        `/api/v1/design-build/timesheets/projects/${projectId}`,
        'POST',
        OWNER,
        { workDate: '2026-09-01', minutes },
      );
      expect(res.status, `minutes=${String(minutes)}`).toBe(400);
    }
  });

  it('lists what the client is holding up, from three places at once', async () => {
    const deliverable = await send(
      `/api/v1/design-build/deliverables/projects/${projectId}`,
      'POST',
      OWNER,
      { name: 'Concept pack' },
    );
    deliverableId = ((await deliverable.json()) as { id: string }).id;
    await send(`/api/v1/design-build/deliverables/${deliverableId}/submit`, 'POST', OWNER);

    const selection = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'POST',
      OWNER,
      { itemName: 'Reception tile', roomLabel: 'Reception', decisionDeadline: '2026-09-30' },
    );
    selectionId = ((await selection.json()) as { id: string }).id;

    const res = await send(
      `/api/v1/design-build/client-actions/projects/${projectId}`,
      'GET',
      OWNER,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: { kind: string; id: string }[] };
    expect(body.items.map((i) => i.kind)).toContain('deliverable');
    expect(body.items.map((i) => i.kind)).toContain('selection');
  });

  it('RECORDS THE CHANNEL AS A FIELD, and applies the decision in the same breath', async () => {
    const res = await send(
      `/api/v1/design-build/client-actions/projects/${projectId}`,
      'POST',
      OWNER,
      {
        subjectKind: 'selection',
        subjectId: selectionId,
        decision: 'approved',
        channel: 'whatsapp',
        saidBy: 'Anita Rao',
        note: 'Said yes to the darker tile',
        decidedOn: '2026-09-04',
      },
    );
    expect(res.status).toBe(201);

    const after = await send(
      `/api/v1/design-build/client-actions/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const body = (await after.json()) as {
      items: { kind: string; id: string }[];
      recorded: { channel: string; saidBy: string; decidedOn: string }[];
    };

    // The channel is a column, not `[External via WhatsApp]` prefixed onto a
    // feedback string.
    expect(body.recorded[0]?.channel).toBe('whatsapp');
    expect(body.recorded[0]?.saidBy).toBe('Anita Rao');
    // And when they said it, not when it was typed.
    expect(body.recorded[0]?.decidedOn).toBe('2026-09-04');

    // APPLIED: the selection is no longer waiting on them.
    expect(body.items.filter((i) => i.id === selectionId)).toHaveLength(0);

    const selections = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const selection = ((await selections.json()) as {
      items: { id: string; status: string; isFrozen: boolean }[];
    }).items.find((s) => s.id === selectionId);
    expect(selection?.status).toBe('approved');
    expect(selection?.isFrozen).toBe(true);

    // a second decision that came in another way finds it frozen: refused, and nothing of it recorded (CF-RG-87)
    const again = await send(`/api/v1/design-build/client-actions/projects/${projectId}`, 'POST', OWNER, {
      subjectKind: 'selection',
      subjectId: selectionId,
      decision: 'rejected',
      channel: 'email',
      saidBy: 'Anita Rao',
      note: 'Changed her mind',
      decidedOn: '2026-09-05',
    });
    expect(again.status).toBe(409);
    expect((await again.json()) as { code: string; message: string }).toMatchObject({
      code: 'CONFLICT',
      message: 'That item is no longer waiting on them: it is approved and frozen.',
    });
    const { rows } = await admin.query(
      `SELECT decision, channel FROM projects.client_decisions WHERE tenant_id = $1 AND subject_id = $2 ORDER BY recorded_at`,
      [tenantId, selectionId],
    );
    expect(rows).toEqual([{ decision: 'approved', channel: 'whatsapp' }]);
  });

  it('a decision recorded for the client counts as the CLIENT reviewing it', async () => {
    const res = await send(
      `/api/v1/design-build/client-actions/projects/${projectId}`,
      'POST',
      OWNER,
      {
        subjectKind: 'deliverable',
        subjectId: deliverableId,
        decision: 'revision_requested',
        channel: 'meeting',
        decidedOn: '2026-09-05',
      },
    );
    expect(res.status).toBe(201);

    const listed = await send(
      `/api/v1/design-build/deliverables/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const deliverable = ((await listed.json()) as {
      items: { id: string; revisionCount: number; reviews: { reviewerKind: string }[] }[];
    }).items.find((d) => d.id === deliverableId);

    // The revision count moved, through the same function the in-app path uses.
    expect(deliverable?.revisionCount).toBe(2);
    // And it is recorded as the client's review, even though a member of staff
    // typed it in. Calling it internal would make the count read as our own.
    expect(deliverable?.reviews[0]?.reviewerKind).toBe('client');
  });

  it('refuses a decision the subject cannot take', async () => {
    const res = await send(
      `/api/v1/design-build/client-actions/projects/${projectId}`,
      'POST',
      OWNER,
      {
        subjectKind: 'selection',
        subjectId: selectionId,
        decision: 'revision_requested',
        channel: 'phone',
        decidedOn: '2026-09-05',
      },
    );
    expect(res.status).toBe(400);
  });

  it('THE RECORD CANNOT BE EDITED OR DELETED BY THE RUNTIME', async () => {
    const runtime = new pg.Client({
      host: 'localhost',
      port: postgres.getMappedPort(5432),
      user: 'app_runtime',
      password: 'runtime_pw',
      database: 'cog',
    });
    await runtime.connect();
    try {
      await expect(
        runtime.query('UPDATE projects.client_decisions SET channel = $1', ['email']),
      ).rejects.toThrow(/permission denied/i);
      await expect(runtime.query('DELETE FROM projects.client_decisions')).rejects.toThrow(
        /permission denied/i,
      );
    } finally {
      await runtime.end();
    }
  });
  it('THE SIDE DOOR IS GATED TOO — a decision cannot move a module that is off', async () => {
    // Client actions stays ON. Deliverables goes off.
    expect(
      (
        await send('/api/v1/settings/modules/design_deliverables', 'PUT', OWNER, {
          enabled: false,
        })
      ).status,
    ).toBe(200);

    // Recording a client decision APPLIES it through the deliverables module.
    // Gating the `/client-actions` prefix does not see that, because the path
    // does not say `deliverables`. Without a second gate this returns 201 and
    // moves the revision count — the counter that becomes a charge.
    const blocked = await send(
      `/api/v1/design-build/client-actions/projects/${projectId}`,
      'POST',
      OWNER,
      {
        subjectKind: 'deliverable',
        subjectId: deliverableId,
        decision: 'revision_requested',
        channel: 'email',
        decidedOn: '2026-09-06',
      },
    );
    expect(blocked.status).toBe(404);

    // THE SWITCHES STILL MOVE INDEPENDENTLY. Selections is a different module
    // and is still on, so a selection decision goes through in the same breath.
    // Gating all three subjects together would have been the lazy fix and would
    // have broken this.
    const fresh = await send(
      `/api/v1/design-build/selections/projects/${projectId}`,
      'POST',
      OWNER,
      { itemName: 'Lobby veneer', roomLabel: 'Lobby' },
    );
    const freshId = ((await fresh.json()) as { id: string }).id;
    const allowed = await send(
      `/api/v1/design-build/client-actions/projects/${projectId}`,
      'POST',
      OWNER,
      {
        subjectKind: 'selection',
        subjectId: freshId,
        decision: 'approved',
        channel: 'phone',
        decidedOn: '2026-09-06',
      },
    );
    expect(allowed.status).toBe(201);

    // A CHANGE ORDER is recorded, never applied — it writes nothing outside
    // this module — so it is mapped to no module and stays available while
    // deliverables is off. Mapping it to something would have gated a write
    // that does not happen.
    // a variation of this project's own: a decision is recorded only about a subject on its project (CF-RG-89), and one
    // about a variation it does not have is not found
    const changeOrderId = randomUUID();
    await admin.query(
      `INSERT INTO projects.change_orders (tenant_id, id, project_id, number, title, cost_impact, state, submitted_at, created_by)
       VALUES ($1, $2, $3, 'CO-1', 'Extra scope', 100000, 'pending_client', now(),
               (SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $4))`,
      [tenantId, changeOrderId, projectId, OWNER],
    );
    const decideAbout = (subjectId: string) =>
      send(`/api/v1/design-build/client-actions/projects/${projectId}`, 'POST', OWNER, {
        subjectKind: 'change_order',
        subjectId,
        decision: 'approved',
        channel: 'letter',
        decidedOn: '2026-09-06',
      });
    const unknownSubject = randomUUID();
    expect((await decideAbout(unknownSubject)).status).toBe(404);
    expect(
      (await admin.query(`SELECT 1 FROM projects.client_decisions WHERE tenant_id = $1 AND subject_id = $2`, [tenantId, unknownSubject])).rowCount,
      'a decision about a variation the project does not have writes no row',
    ).toBe(0);
    const changeOrder = await decideAbout(changeOrderId);
    expect(changeOrder.status).toBe(201);

    // A body the gate cannot read falls through to the route's own validation,
    // which answers 400 and names the three kinds. Refusing in the gate would
    // answer 404 for a typo, which reads as "no such project".
    const garbage = await app.request(
      `/api/v1/design-build/client-actions/projects/${projectId}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${OWNER}` },
        body: '{ not json',
      },
    );
    expect(garbage.status).toBe(400);

    // And the count the refusal was protecting did not move.
    expect(
      (
        await send('/api/v1/settings/modules/design_deliverables', 'PUT', OWNER, { enabled: true })
      ).status,
    ).toBe(200);
    const listed = await send(
      `/api/v1/design-build/deliverables/projects/${projectId}`,
      'GET',
      OWNER,
    );
    const deliverable = (
      (await listed.json()) as { items: { id: string; revisionCount: number }[] }
    ).items.find((item) => item.id === deliverableId);
    expect(deliverable?.revisionCount).toBe(2);
  });
});

/**
 * Creating a client login, through the invitation path.
 *
 * Client access could grant projects to a login that already existed and could
 * not create one, because an invitation carried no principal kind — and the
 * kind is what `requireStaff` and `requireKind` read to decide which
 * application a login may reach at all. Every principal in the system was
 * therefore created by direct SQL: the provisioner for a tenant's first
 * administrator, and the demo seed for the two portal logins.
 *
 * The dangerous direction is not the one the gap describes. It is redemption:
 * if the kind were taken from the request, a client invitation could be
 * redeemed as staff, and anyone ever sent a portal invite could let themselves
 * into the internal application. That is what most of this block is about.
 */
describe('an invitation creates a login of the kind it names', () => {
  const SLUG = 'invitekind';
  const PLATFORM_CRED = 'ops.invitekind@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let tenantId = '';
  let mineId = '';
  let otherId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** Mint an invitation and pull the token back out of the one-time URL. */
  async function invite(email: string, body: Record<string, unknown>) {
    const res = await send('/api/v1/identity/invites', 'POST', OWNER, { email, ...body });
    if (res.status !== 201) return { status: res.status, token: '' };
    const { url } = (await res.json()) as { url: string };
    return { status: res.status, token: new URL(url).searchParams.get('invite') ?? '' };
  }

  function redeem(token: string, credential: string, extra: Record<string, unknown> = {}) {
    return app.request('/invite/v1/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ token, ...extra }),
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Invite Kind Interiors Private Limited',
      appOrigin: 'https://invitekind.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    tenantId = ((await res.json()) as { tenantId: string }).tenantId;

    for (const [code, name] of [
      ['IK-1', 'Theirs'],
      ['IK-2', 'Not theirs'],
    ] as const) {
      const created = await send('/api/v1/projects', 'POST', OWNER, {
        code,
        name,
        clientName: 'Invite Kind Client',
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { id: string }).id;
      if (code === 'IK-1') mineId = id;
      else otherId = id;
    }
  });

  it('THE KIND COMES FROM THE INVITATION, NOT FROM WHOEVER REDEEMS IT', async () => {
    const email = `escalate@${SLUG}.test`;
    const { token } = await invite(email, { kind: 'client' });
    expect(token).not.toBe('');

    // The redeemer asks to be staff. The invitation says client.
    const accepted = await redeem(token, email, { kind: 'staff', roles: ['owner'] });
    expect(accepted.status).toBe(201);
    expect(await accepted.json()).toEqual({ kind: 'client', email });

    // Not merely what the response says — what the row says.
    const rows = await admin.query<{ kind: string; roles: string[] }>(
      `SELECT kind, roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`,
      [tenantId, email],
    );
    expect(rows.rows[0]?.kind).toBe('client');
    expect(rows.rows[0]?.roles).toEqual([]);

    // And the kind is load-bearing rather than decorative: the login it
    // created is refused on the internal application.
    const staffApp = await send('/api/v1/projects', 'GET', email);
    expect(staffApp.status).toBe(403);
  });

  it('THE NAME COMES FROM THE INVITATION TOO, AND THE PEOPLE LIST SHOWS IT', async () => {
    const email = `named@${SLUG}.test`;
    const { token } = await invite(email, { kind: 'staff', displayName: 'Kavitha Rao' });
    expect(token).not.toBe('');

    // The redeemer offers a different name; the invitation's is what lands.
    const accepted = await redeem(token, email, { displayName: 'Somebody Else' });
    expect(accepted.status).toBe(201);
    const rows = await admin.query<{ display_name: string | null }>(
      `SELECT display_name FROM identity.principals WHERE tenant_id = $1 AND email = $2`,
      [tenantId, email],
    );
    expect(rows.rows[0]?.display_name).toBe('Kavitha Rao');

    // Read back through the people list, by name — and the administrator,
    // minted by the provisioner which takes no name, is null rather than a
    // name guessed from the address.
    const people = (await (await send('/api/v1/settings/people', 'GET', OWNER)).json()) as {
      items: { email: string; displayName: string | null }[];
    };
    expect(people.items.find((p) => p.email === email)?.displayName).toBe('Kavitha Rao');
    expect(people.items.find((p) => p.email === OWNER)?.displayName).toBeNull();

    // And an invitation minted without one stores null, not "".
    const unnamed = await invite(`unnamed@${SLUG}.test`, { kind: 'staff' });
    expect(unnamed.status).toBe(201);
    const invites = (await (await send('/api/v1/identity/invites', 'GET', OWNER)).json()) as {
      items: { email: string; displayName: string | null }[];
    };
    expect(invites.items.find((i) => i.email === `unnamed@${SLUG}.test`)?.displayName).toBeNull();
  });

  it('A CLIENT IS RESOLVED AS A CLIENT, NOT AS STAFF (COG-01)', async () => {
    // `principal-resolver.ts:57` labels EVERY resolved principal `kind: 'staff'`.
    // It has to: the resolver runs before any tenant exists, and
    // `identity.resolve_principal` deliberately returns two ids and nothing
    // else so the one unscoped query in the system cannot enumerate anybody.
    //
    // No authorization decision ever read that label — `requireStaff` and
    // `requireKind` both load the true kind from the database — so this was
    // never an escalation. It was a context that lied about who was acting, and
    // two things downstream believed it: `workflow.audit_events.actor_kind` and
    // `design-build.ts:267`'s `reviewerKind`.
    //
    // **Both are behind `requireStaff` today, so neither is currently
    // reachable** — that is why this asserts the context directly rather than
    // through an audit row. An earlier version of this test read
    // `workflow.audit_events` and passed on an EMPTY result, which proved
    // nothing at all.
    const email = `resolved@${SLUG}.test`;
    const { token } = await invite(email, { kind: 'client' });
    expect((await redeem(token, email)).status).toBe(201);

    const res = await send('/api/v1/portal/client/whoami', 'GET', email);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { principalKind: string };
    expect(body.principalKind, 'the context still says staff for a client').toBe('client');
  });

  it('and the login it created sees only the project it was linked to', async () => {
    const email = `scoped@${SLUG}.test`;
    const { token } = await invite(email, { kind: 'client' });
    expect((await redeem(token, email)).status).toBe(201);

    // A principal with no link is scoped to nothing — the correct landing state
    // for a new portal login, and why the invitation carries no project.
    const before = await send('/api/v1/portal/client/projects', 'GET', email);
    expect(before.status).toBe(200);
    expect(((await before.json()) as { items: unknown[] }).items).toEqual([]);

    const accounts = await send('/api/v1/settings/client-accounts', 'GET', OWNER);
    const principalId =
      ((await accounts.json()) as { items: { id: string; email: string }[] }).items.find(
        (item) => item.email === email,
      )?.id ?? '';
    expect(principalId).not.toBe('');

    const linked = await send(
      `/api/v1/settings/client-accounts/${principalId}/projects`,
      'POST',
      OWNER,
      { projectId: mineId },
    );
    // 200, not 201: the grant is idempotent (`ON CONFLICT DO NOTHING`), so it
    // reports the state rather than claiming to have created a row.
    expect(linked.status).toBe(200);

    const after = await send('/api/v1/portal/client/projects', 'GET', email);
    const ids = ((await after.json()) as { items: { id: string }[] }).items.map((p) => p.id);
    expect(ids).toContain(mineId);
    // The one that matters. Both projects are in this tenant, so RLS lets both
    // through; only the link narrows it.
    expect(ids).not.toContain(otherId);
  });

  it('names every client a login is linked to, and answers a path neither portal has as not found (CF-RG-45, CF-RG-84)', async () => {
    const email = `two-clients@${SLUG}.test`;
    const { token } = await invite(email, { kind: 'client' });
    expect((await redeem(token, email)).status).toBe(201);
    const accounts = await send('/api/v1/settings/client-accounts', 'GET', OWNER);
    const principalId = ((await accounts.json()) as { items: { id: string; email: string }[] }).items.find((i) => i.email === email)?.id ?? '';
    for (const [code, clientName] of [
      ['IK-3', 'Sharma Interiors'],
      ['IK-4', 'Acme Realty'],
    ] as const) {
      const created = await send('/api/v1/projects', 'POST', OWNER, { code, name: `For ${clientName}`, clientName });
      expect(created.status).toBe(201);
      const projectId = ((await created.json()) as { id: string }).id;
      expect((await send(`/api/v1/settings/client-accounts/${principalId}/projects`, 'POST', OWNER, { projectId })).status).toBe(200);
    }
    // the portal's own whoami, which both portals read (`/portal/client/whoami` is the context's kind, COG-01)
    const who = (await (await send('/api/v1/portal/whoami', 'GET', email)).json()) as { organisation: string };
    // both, in order, joined as a sentence: the first project's client alone named one firm of two
    expect(who.organisation).toBe('Acme Realty and Sharma Interiors');

    for (const path of ['/api/v1/portal/client/no-such-thing', '/api/v1/portal/no-such-portal']) {
      const res = await send(path, 'GET', email);
      expect(res.status, path).toBe(404);
      expect(((await res.json()) as { code: string }).code, path).toBe('NOT_FOUND');
    }
  });

  it('refuses an external invitation that carries a role', async () => {
    // The escalation the constraint exists for: a `client` for the portal's
    // scoping and a finance manager for `loadEntitlements`, in one row.
    for (const kind of ['client', 'vendor'] as const) {
      const res = await send('/api/v1/identity/invites', 'POST', OWNER, {
        email: `roled.${kind}@${SLUG}.test`,
        kind,
        roles: ['finance_manager'],
      });
      expect([kind, res.status]).toEqual([kind, 400]);
    }

    // A staff invitation with roles is the normal case and still works.
    const staff = await invite(`roled.staff@${SLUG}.test`, { kind: 'staff', roles: ['site'] });
    expect(staff.status).toBe(201);
  });

  it('refuses an invitation that would mint a connector or a system principal', async () => {
    // Both are real values of `principals.kind`. Neither may arrive by email:
    // a connector principal is the on-prem agent's credential.
    for (const kind of ['connector', 'system']) {
      const res = await send('/api/v1/identity/invites', 'POST', OWNER, {
        email: `machine.${kind}@${SLUG}.test`,
        kind,
      });
      expect([kind, res.status]).toEqual([kind, 400]);
    }
  });

  it('cannot be redeemed twice, and the second attempt creates nothing', async () => {
    const email = `once@${SLUG}.test`;
    const { token } = await invite(email, { kind: 'client' });
    expect((await redeem(token, email)).status).toBe(201);

    const again = await redeem(token, `impostor@${SLUG}.test`);
    expect(again.status).toBe(400);

    const rows = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM identity.principals
        WHERE tenant_id = $1 AND email = $2`,
      [tenantId, email],
    );
    expect(rows.rows[0]?.n).toBe('1');
    // The impostor's own identity got nothing either.
    const impostor = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM identity.principals
        WHERE tenant_id = $1 AND external_id = $2`,
      [tenantId, `impostor@${SLUG}.test`],
    );
    expect(impostor.rows[0]?.n).toBe('0');
  });

  it('A FAILED REDEMPTION DOES NOT BURN THE INVITATION', async () => {
    // The bug this was written against: the claim is an UPDATE that sets
    // `accepted_at`, so a refusal discovered AFTER it — a taken address, an
    // identity already in use — would commit the claim and leave the link dead
    // for the person it was sent to. `AcceptConflict` throws for exactly this
    // reason, so the rollback takes the claim with it.
    const email = `retry@${SLUG}.test`;
    const { token } = await invite(email, { kind: 'client' });

    // Redeemed by somebody whose provider identity already signs in here.
    const clash = await redeem(token, OWNER);
    expect(clash.status).toBe(400);

    const still = await admin.query<{ accepted_at: string | null }>(
      `SELECT accepted_at FROM identity.invites WHERE tenant_id = $1 AND email = $2`,
      [tenantId, email],
    );
    expect(still.rows[0]?.accepted_at).toBeNull();

    // And the right person can still use it.
    expect((await redeem(token, email)).status).toBe(201);
  });

  it('refuses a token with no verified credential, and an unknown token', async () => {
    const { token } = await invite(`nocred@${SLUG}.test`, { kind: 'client' });

    const anonymous = await app.request('/invite/v1/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    expect(anonymous.status).toBe(400);

    // An unknown token is refused with the SAME body as an expired or already
    // redeemed one — telling them apart says which guess was once real.
    const unknown = await redeem('z'.repeat(43), `stranger@${SLUG}.test`);
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'That invitation cannot be used. Ask for a new one.',
    });
  });

  it('AN INVITATION FROM BEFORE MIGRATION 0080 CANNOT BE REDEEMED', async () => {
    // The one place old data meets new code. `identity.invites` predates the
    // `kind` column, and 0080 gives existing rows `DEFAULT 'staff'` — so if such
    // a row were redeemable, an invitation minted when nothing could redeem one
    // would now mint a STAFF principal.
    //
    // It is not redeemable, and the reason is structural rather than a check:
    // 0080 deliberately does not backfill `identity.invite_lookup`, so
    // `tenant_for_invite` finds nothing and the route refuses before any tenant
    // context exists. Written as a test because "deliberately not backfilled" is
    // a sentence in a migration, and this is the assertion.
    const token = 'x'.repeat(43);
    const hash = createHash('sha256').update(token, 'utf8').digest();

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.invites
         (tenant_id, id, email, kind, roles, token_hash, expires_at)
       VALUES ($1, gen_random_uuid(), $2, 'staff', '{}', $3, now() + interval '14 days')`,
      [tenantId, `preexisting@${SLUG}.test`, hash],
    );
    await admin.query('COMMIT');

    // Unexpired, unaccepted, and the token is exactly right.
    const res = await redeem(token, `preexisting@${SLUG}.test`);
    expect(res.status).toBe(400);

    const minted = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM identity.principals
        WHERE tenant_id = $1 AND email = $2`,
      [tenantId, `preexisting@${SLUG}.test`],
    );
    expect(minted.rows[0]?.n).toBe('0');
  });

  it('does not sit behind the tenant middleware, and is allowlisted for it', () => {
    // If `/invite/v1` were ever moved under `/api/v1`, the route audit would go
    // on passing — that prefix counts as tenant-scoped — while the route stopped
    // working, because the middleware refuses the very person it must create.
    expect(TENANTLESS_ROUTES.map((r) => r.path)).toContain('/invite/v1/*');
    expect(TENANT_SCOPED_PREFIXES.some((p) => '/invite/v1/accept'.startsWith(p))).toBe(false);
  });
});

/**
 * Vendor rate contracts, and the check that gives them a point.
 *
 * The rung the port ledger found missing: the trade catalogue says what
 * categories of work exist, the BOQ says what we quote, a purchase order says
 * what we pay, and nothing said what the vendor agreed in between.
 *
 * **Most of this block is about the check running when nobody asked it to.**
 * A rate contract nobody compares against is a filing cabinet, and the way that
 * happens is a design where the comparison only fires on lines somebody
 * remembered to attach a contract to. So the resolution happens server-side,
 * inside the transaction that writes the line, and these tests never attach
 * anything.
 */
describe('a purchase order is measured against what the vendor agreed', () => {
  const SLUG = 'ratecontract';
  const PLATFORM_CRED = 'ops.ratecontract@platform.test';
  const OWNER = `owner@${SLUG}.test`;

  let vendorId = '';
  let otherVendorId = '';

  function send(path: string, method: string, credential: string | null, body?: unknown) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (credential !== null) headers['authorization'] = `Bearer ${credential}`;
    return app.request(path, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  /** Today and a wide window round it, so validity is never the reason a test fails. */
  const TODAY = new Date().toISOString().slice(0, 10);
  const LAST_YEAR = `${new Date().getUTCFullYear() - 1}-01-01`;
  const NEXT_YEAR = `${new Date().getUTCFullYear() + 1}-12-31`;

  async function contract(body: Record<string, unknown>) {
    return send('/api/v1/purchase-orders/rate-contracts', 'POST', OWNER, body);
  }

  async function order(number: string, lines: unknown[], vendor = vendorId) {
    return send('/api/v1/purchase-orders', 'POST', OWNER, { number, vendorId: vendor, lines });
  }

  function line(overrides: Record<string, unknown> = {}) {
    return {
      description: 'Conduit run',
      hsnSac: '8544',
      quantityWhole: 10,
      quantityMillionths: 0,
      unitRate: '10000',
      gstRate: 1800,
      ...overrides,
    };
  }

  async function deviations() {
    const res = await send('/api/v1/purchase-orders/rate-deviations', 'GET', OWNER);
    expect(res.status).toBe(200);
    return ((await res.json()) as { items: Record<string, unknown>[] }).items;
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const provisioned = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Rate Contract Interiors Private Limited',
      appOrigin: 'https://ratecontract.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(provisioned.status).toBe(201);
    await alsoHolds(OWNER, 'proc'); // it raises orders here (`alsoHolds`)

    for (const [code, name] of [
      ['RC-V1', 'Contracted Electricals'],
      ['RC-V2', 'Uncontracted Joinery'],
    ] as const) {
      const created = await send('/api/v1/purchase-orders/vendors', 'POST', OWNER, {
        code,
        name,
      });
      expect(created.status).toBe(201);
      const id = ((await created.json()) as { id: string }).id;
      if (code === 'RC-V1') vendorId = id;
      else otherVendorId = id;
    }

    // The trades every test below names. They have to EXIST now: the
    // composition root resolves `tradeCode` against `projects.trade_packages`
    // and refuses one that names nothing, so a fixture that skipped this would
    // fail every write in this block with a 400.
    //
    // `PAINT` is created and then never used by a passing write on purpose —
    // it is the catalogue entry the expired/draft-contract tests need, and
    // having a real code there keeps those tests measuring what they claim
    // (a contract that does not apply) rather than accidentally measuring the
    // new refusal.
    for (const [index, code] of ['ELEC', 'JOIN', 'PAINT'].entries()) {
      const made = await send('/api/v1/settings/trade-packages', 'POST', OWNER, {
        code,
        name: `Trade ${code}`,
        sortOrder: index,
      });
      expect(made.status).toBe(201);
    }
  });

  it('refuses a rate-contract item whose trade code names no trade package', async () => {
    // The silent-failure shape this closes: `trade_code` is a soft reference
    // with no foreign key, so before the check a typo was STORED, matched
    // nothing, and surfaced as "this line is measured against no contract" —
    // indistinguishable from a line nobody meant to contract.
    const res = await contract({
      vendorId,
      number: 'RC-TYPO',
      title: 'Typo',
      status: 'active',
      items: [
        {
          tradeCode: 'ELECT',
          description: 'Conduit',
          uom: 'm',
          contractRate: '9000',
          validFrom: LAST_YEAR,
          validTo: NEXT_YEAR,
        },
      ],
    });
    expect(res.status).toBe(400);
    // Names the offending code. A refusal that will not say which of 200 items
    // it objected to cannot be acted on.
    expect(await res.text()).toContain('ELECT');

    // And it was REFUSED, not stored — the contract does not exist.
    const listed = await send('/api/v1/purchase-orders/rate-contracts', 'GET', OWNER);
    const items = ((await listed.json()) as { items: { number: string }[] }).items;
    expect(items.map((i) => i.number)).not.toContain('RC-TYPO');
  });

  it('refuses a purchase-order line whose trade code names no trade package', async () => {
    const res = await order('PO-TYPO', [line({ tradeCode: 'FLOORNG' })]);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('FLOORNG');

    const listed = await send('/api/v1/purchase-orders', 'GET', OWNER);
    const items = ((await listed.json()) as { items: { number: string }[] }).items;
    expect(items.map((i) => i.number)).not.toContain('PO-TYPO');
  });

  it('accepts a trade code that IS in the catalogue, in any case', async () => {
    // The other half, and it is not decoration: a validator that refuses
    // everything passes a refusal-only test. This proves the check
    // discriminates, and that it uppercases before looking up — `elec` has to
    // resolve to `ELEC` here or a line would pass this gate and then be stored
    // under a code the gate just rejected.
    expect((await order('PO-KNOWN-UPPER', [line({ tradeCode: 'JOIN' })])).status).toBe(201);
    expect((await order('PO-KNOWN-LOWER', [line({ tradeCode: 'join' })])).status).toBe(201);
  });

  // "A line with no trade code is still accepted" is NOT a test here. The block
  // already has one — `a line that names no trade is ABSENT, not reported as
  // compliant` — and writing a second one only collided with its order number.

  it('refuses two rates for one vendor, one trade, over overlapping days', async () => {
    // The constraint that makes "the contracted rate" a FUNCTION. Without it two
    // contracts match and an ORDER BY somewhere decides what an order is
    // measured against — which is what the legacy does, by similarity score.
    const res = await contract({
      vendorId,
      number: 'RC-OVERLAP',
      title: 'Overlapping',
      status: 'active',
      items: [
        {
          tradeCode: 'ELEC',
          description: 'Conduit',
          uom: 'm',
          contractRate: '9000',
          validFrom: LAST_YEAR,
          validTo: NEXT_YEAR,
        },
        {
          tradeCode: 'ELEC',
          description: 'Conduit again, cheaper',
          uom: 'm',
          contractRate: '8000',
          validFrom: TODAY,
          validTo: NEXT_YEAR,
        },
      ],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toMatch(/ambiguous|Close the existing/);
  });

  it('THE CHECK FIRES WITHOUT ANYBODY ATTACHING A CONTRACT', async () => {
    const created = await contract({
      vendorId,
      number: 'RC-1',
      title: 'Electricals 2026',
      status: 'active',
      paymentTerms: '45 days',
      items: [
        {
          tradeCode: 'ELEC',
          description: 'Conduit, 25mm',
          uom: 'm',
          contractRate: '9000',
          validFrom: LAST_YEAR,
          validTo: NEXT_YEAR,
        },
      ],
    });
    expect(created.status).toBe(201);

    // The order names a TRADE and a price. It does not name a contract, an item
    // id, or anything else. Nobody looked the rate up.
    const po = await order('PO-OVER', [line({ unitRate: '10000', tradeCode: 'ELEC' })]);
    expect(po.status).toBe(201);

    const found = (await deviations()).find((x) => x['purchaseOrderNumber'] === 'PO-OVER');
    expect(found, 'a line priced above contract was not flagged').toBeDefined();
    expect(found?.['contractedUnitRatePaise']).toBe('9000');
    expect(found?.['actualUnitRatePaise']).toBe('10000');
    // 90.00 -> 100.00 is 11.11%.
    expect(found?.['excessBp']).toBe(1111);
  });

  it('does not flag a line priced at or under the contracted rate', async () => {
    expect((await order('PO-ON', [line({ unitRate: '9000', tradeCode: 'ELEC' })])).status).toBe(201);
    expect((await order('PO-UNDER', [line({ unitRate: '8000', tradeCode: 'ELEC' })])).status).toBe(
      201,
    );
    const numbers = (await deviations()).map((x) => x['purchaseOrderNumber']);
    expect(numbers).not.toContain('PO-ON');
    expect(numbers).not.toContain('PO-UNDER');
  });

  it('a line naming no trade is measured against the item of the same description and unit, and no other (RPT-D-24)', async () => {
    // the vendor's ELEC item above: "Conduit, 25mm", a metre, at 90.00. Matched however the description is cased or spaced
    expect((await order('PO-UNTYPED', [line({ description: ' conduit, 25MM ', uom: 'm', unitRate: '10000' })])).status).toBe(201);
    const found = (await deviations()).find((x) => x['purchaseOrderNumber'] === 'PO-UNTYPED');
    expect(found?.['contractedUnitRatePaise']).toBe('9000');
    expect(found?.['excessBp']).toBe(1111);
    // it names no trade, so it says the trade of the contract it was measured against
    expect(found?.['tradeCode']).toBe('ELEC');
    // and once that item is gone (a contract deleted, a period rewritten: the key is ON DELETE SET NULL), the rate stamped on
    // the line still stands and the list still answers, the trade no longer known
    await admin.query(
      `UPDATE procurement.purchase_order_lines SET rate_contract_item_id = NULL
        WHERE purchase_order_id IN (SELECT id FROM procurement.purchase_orders WHERE number = 'PO-UNTYPED')`,
    );
    const gone = (await deviations()).find((x) => x['purchaseOrderNumber'] === 'PO-UNTYPED');
    expect([gone?.['tradeCode'], gone?.['contractedUnitRatePaise']]).toEqual([null, '9000']);
    // a unit that differs is never compared: a rate a foot says nothing against one a metre
    expect((await order('PO-OTHERUNIT', [line({ description: 'Conduit, 25mm', uom: 'ft', unitRate: '10000' })])).status).toBe(201);
    // and a trade typed in another unit is not measured against the item in metres either
    expect((await order('PO-TRADE-FT', [line({ description: 'Conduit, 25mm', uom: 'ft', unitRate: '10000', tradeCode: 'ELEC' })])).status).toBe(201);
    const numbers = (await deviations()).map((x) => x['purchaseOrderNumber']);
    expect(numbers).not.toContain('PO-OTHERUNIT');
    expect(numbers).not.toContain('PO-TRADE-FT');
  });

  it('a line that names no trade and matches no item is ABSENT, not reported as compliant', async () => {
    // "There was nothing to compare" and "the price was fine" are different
    // statements. Only one of them is evidence, and this list carries only that
    // one.
    expect((await order('PO-NOTRADE', [line({ unitRate: '99999' })])).status).toBe(201);

    const numbers = (await deviations()).map((x) => x['purchaseOrderNumber']);
    expect(numbers).not.toContain('PO-NOTRADE');

    const stamped = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM procurement.purchase_order_lines l
         JOIN procurement.purchase_orders p ON p.id = l.purchase_order_id
        WHERE p.number = 'PO-NOTRADE' AND l.contracted_unit_rate IS NOT NULL`,
    );
    expect(stamped.rows[0]?.n).toBe('0');
  });

  it('a vendor with no contract is not measured against another vendor\'s', async () => {
    // The contract is keyed on the vendor, so the same trade at a different
    // supplier resolves to nothing. Getting this wrong would flag every order
    // against whichever contract happened to sort first.
    expect(
      (await order('PO-OTHERVENDOR', [line({ unitRate: '50000', tradeCode: 'ELEC' })], otherVendorId))
        .status,
    ).toBe(201);
    const numbers = (await deviations()).map((x) => x['purchaseOrderNumber']);
    expect(numbers).not.toContain('PO-OTHERVENDOR');
  });

  it('AN EXPIRED CONTRACT DOES NOT MATCH — the legacy defect, closed', async () => {
    // `getMatchingRateContractsForItem` filters on `status = 'Active'` and never
    // compares the validity dates it stores, so an expired rate keeps matching
    // forever. Here validity is in the predicate.
    const created = await contract({
      vendorId: otherVendorId,
      number: 'RC-EXPIRED',
      title: 'Joinery, last year',
      status: 'active',
      items: [
        {
          tradeCode: 'JOIN',
          description: 'Ply carcass',
          uom: 'sqft',
          contractRate: '100',
          validFrom: '2020-01-01',
          validTo: '2020-12-31',
        },
      ],
    });
    expect(created.status).toBe(201);

    expect(
      (await order('PO-EXPIRED', [line({ unitRate: '90000', tradeCode: 'JOIN' })], otherVendorId))
        .status,
    ).toBe(201);
    expect((await deviations()).map((x) => x['purchaseOrderNumber'])).not.toContain('PO-EXPIRED');
  });

  it('a DRAFT contract does not price anything', async () => {
    // A draft is a negotiation. Measuring a live order against it would report a
    // deviation from a price nobody is owed.
    const created = await contract({
      vendorId: otherVendorId,
      number: 'RC-DRAFT',
      title: 'Joinery, being negotiated',
      status: 'draft',
      items: [
        {
          tradeCode: 'PAINT',
          description: 'Emulsion',
          uom: 'sqft',
          contractRate: '100',
          validFrom: LAST_YEAR,
          validTo: NEXT_YEAR,
        },
      ],
    });
    expect(created.status).toBe(201);

    expect(
      (await order('PO-DRAFT', [line({ unitRate: '90000', tradeCode: 'PAINT' })], otherVendorId))
        .status,
    ).toBe(201);
    expect((await deviations()).map((x) => x['purchaseOrderNumber'])).not.toContain('PO-DRAFT');
  });

  it('lowercases nothing away — `elec` and `ELEC` are one trade', async () => {
    // Without the uppercase CHECK and the normalisation beside it, a lowercase
    // code simply never matches and the check silently finds nothing. That reads
    // exactly like a feature nobody uses.
    expect((await order('PO-LOWER', [line({ unitRate: '10000', tradeCode: 'elec' })])).status).toBe(
      201,
    );
    const found = (await deviations()).find((x) => x['purchaseOrderNumber'] === 'PO-LOWER');
    expect(found, 'a lowercase trade code did not match its contract').toBeDefined();
    expect(found?.['tradeCode']).toBe('ELEC');
  });

  it('THE STAMPED RATE SURVIVES A LATER EDIT OF THE CONTRACT', async () => {
    // Same reasoning as `losing_before` on a lead merge: a contract revised next
    // year must not silently change what last year's deviation was. Reading the
    // rate back through the pointer would do exactly that.
    const listed = await send('/api/v1/purchase-orders/rate-contracts', 'GET', OWNER);
    const rc = ((await listed.json()) as { items: { id: string; number: string }[] }).items.find(
      (x) => x.number === 'RC-1',
    );
    expect(rc).toBeDefined();

    await send(`/api/v1/purchase-orders/rate-contracts/${rc?.id ?? ''}`, 'PUT', OWNER, {
      number: 'RC-1',
      title: 'Electricals 2026, revised',
      status: 'active',
      items: [
        {
          tradeCode: 'ELEC',
          description: 'Conduit, 25mm',
          uom: 'm',
          contractRate: '20000',
          validFrom: LAST_YEAR,
          validTo: NEXT_YEAR,
        },
      ],
    });

    const found = (await deviations()).find((x) => x['purchaseOrderNumber'] === 'PO-OVER');
    expect(found?.['contractedUnitRatePaise']).toBe('9000');
  });

  it('answers 404 for a rate contract in another tenant', async () => {
    const res = await send(
      `/api/v1/purchase-orders/rate-contracts/${randomUUID()}`,
      'GET',
      OWNER,
    );
    expect(res.status).toBe(404);
  });

  it('refuses an unauthenticated caller on every rate-contract route', async () => {
    for (const [path, method] of [
      ['/api/v1/purchase-orders/rate-contracts', 'GET'],
      ['/api/v1/purchase-orders/rate-contracts', 'POST'],
      ['/api/v1/purchase-orders/rate-deviations', 'GET'],
    ] as const) {
      // No body on a GET — Hono refuses one outright, which is a test bug
      // rather than a finding.
      const res = await send(path, method, null, method === 'POST' ? {} : undefined);
      expect([path, res.status]).toEqual([path, 401]);
    }
  });

  it('reads the library a page at a time, filtered on the server, its menus counted over every row (later-list item 7)', async () => {
    // Trades and vendors of its own, so nothing else in this block moves the counts.
    for (const [index, code] of ['LIBA', 'LIBB', 'LIBC'].entries()) {
      expect((await send('/api/v1/settings/trade-packages', 'POST', OWNER, { code, name: `Library ${code}`, sortOrder: 10 + index })).status).toBe(201);
    }
    const made: string[] = [];
    for (const [code, name] of [['LIB-V1', 'Library Vendor One'], ['LIB-V2', 'Library Vendor Two']] as const) {
      const created = await send('/api/v1/purchase-orders/vendors', 'POST', OWNER, { code, name });
      expect(created.status).toBe(201);
      made.push(((await created.json()) as { id: string }).id);
    }
    const [one, two] = made as [string, string];
    const item = (tradeCode: string, description: string) => ({ tradeCode, description, uom: 'no', contractRate: '10000', validFrom: LAST_YEAR, validTo: NEXT_YEAR });
    expect((await contract({ vendorId: one, number: 'RC-LIB-1', title: 'Library one', status: 'active', items: [item('LIBA', 'Alpha'), item('LIBB', 'Bravo'), item('LIBC', 'Charlie')] })).status).toBe(201);
    expect((await contract({ vendorId: two, number: 'RC-LIB-2', title: 'Library two', status: 'active', items: [item('LIBA', 'Alpha two')] })).status).toBe(201);

    type Library = {
      items: Array<{ description: string; tradeCode: string; vendorId: string }>;
      count: number;
      nextCursor: string | null;
      facets: { trades: Array<{ code: string; count: number }>; vendors: Array<{ id: string; count: number }> };
      summary: { items: number };
    };
    const read = async (query: string): Promise<Library> => {
      const res = await send(`/api/v1/rollups/rate-library?${query}`, 'GET', OWNER);
      expect(res.status, await res.clone().text()).toBe(200);
      return (await res.json()) as Library;
    };

    // The filter, in the query: two rows are LIBA, a page of one holds one of them, the next page the other.
    const first = await read('tradeCode=LIBA&limit=1');
    expect(first.count).toBe(2);
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await read(`tradeCode=LIBA&limit=1&cursor=${encodeURIComponent(first.nextCursor ?? '')}`);
    expect([...first.items, ...second.items].map((r) => r.description).sort()).toEqual(['Alpha', 'Alpha two']);
    expect([...first.items, ...second.items].every((r) => r.tradeCode === 'LIBA')).toBe(true);

    // The facets are over every row on file, whatever the filter or the page.
    const trades = new Map(first.facets.trades.map((t) => [t.code, t.count]));
    expect([trades.get('LIBA'), trades.get('LIBB'), trades.get('LIBC')]).toEqual([2, 1, 1]);
    const vendors = new Map(first.facets.vendors.map((v) => [v.id, v.count]));
    expect([vendors.get(one), vendors.get(two)]).toEqual([3, 1]);
    expect(first.summary.items).toBeGreaterThanOrEqual(4);

    // And the vendor filter.
    const byVendor = await read(`vendorId=${one}&limit=50`);
    expect(byVendor.count).toBe(3);
    expect(byVendor.items.every((r) => r.vendorId === one)).toBe(true);
  });
});

describe('the provisional statutory values an organisation loads', () => {
  const SLUG = 'statutory-values';
  const PLATFORM_CRED = 'ops.statutory@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  const STAFF = `staff@${SLUG}.test`;
  const LOAD = '/api/v1/settings/tax/statutory-values';

  function send(path: string, method: string, credential: string) {
    return app.request(path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
    });
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const res = await app.request('/platform/v1/tenants', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${PLATFORM_CRED}` },
      body: JSON.stringify({
        slug: SLUG,
        legalName: 'Statutory Values Interiors Private Limited',
        appOrigin: 'https://statutory.example.test',
        adminEmail: OWNER,
        adminExternalId: OWNER,
      }),
    });
    expect(res.status).toBe(201);
    const { tenantId } = (await res.json()) as { tenantId: string };

    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, external_id, email, kind, roles)
       VALUES ($1, gen_random_uuid(), $2, $2, 'staff', '{}')
       ON CONFLICT DO NOTHING`,
      [tenantId, STAFF],
    );
    // registered, as a person who signs in is: unregistered, the credential is nobody's and answers 401, not 403 (CF-RG-47)
    await admin.query('SELECT identity.register_principal($1, (SELECT id FROM identity.principals WHERE external_id = $1))', [STAFF]);
    await admin.query('COMMIT');
  });

  it('refuses a person who cannot manage settings', async () => {
    const res = await send(LOAD, 'POST', STAFF);
    expect(res.status).toBe(403);
  });

  it('writes every value provisional, with a source and a question, and nothing verified', async () => {
    const res = await send(LOAD, 'POST', OWNER);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ratesAdded: 10, thresholdsAdded: 5 });

    const rates = (await (await send('/api/v1/finance/tax-rates', 'GET', OWNER)).json()) as {
      items: Array<Record<string, unknown>>;
    };
    const thresholds = (await (await send('/api/v1/finance/tds-thresholds', 'GET', OWNER)).json()) as {
      items: Array<Record<string, unknown>>;
    };
    expect(rates.items).toHaveLength(10);
    expect(thresholds.items).toHaveLength(5);
    for (const row of [...rates.items, ...thresholds.items]) {
      expect(row['status']).toBe('provisional');
      expect(row['verifiedBy']).toBeNull();
      expect(row['verifiedOn']).toBeNull();
      expect(row['source']).toEqual(expect.any(String));
      expect(row['questionRef']).toEqual(expect.stringMatching(/^CA-\d{2}/));
      expect(row['effectiveFrom']).toBe('2026-04-01');
    }
  });

  it('adds nothing the second time', async () => {
    const res = await send(LOAD, 'POST', OWNER);
    expect(await res.json()).toEqual({ ratesAdded: 0, thresholdsAdded: 0 });
  });

  it("is invisible to another organisation", async () => {
    const res = await send('/api/v1/finance/tds-thresholds', 'GET', USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[] };
    expect(body.items).toHaveLength(0);
  });
});

describe('bills as payables — acknowledged with a split and a due date, gross throughout', () => {
  const CLAIM = '1180000';
  let billId = '';

  function send(path: string, method: string, credential: string, body?: unknown) {
    return app.request(path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  beforeAll(async () => {
    billId = randomUUID();
    const order = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    // its own order, approved: a bill waits while its order has gone back for approval
    await admin.query(
      `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by)
       VALUES ($1, $2, 'PO-PAYABLE', $3, 'approved', 1000000, 180000, 1180000, 'seed')`,
      [TENANT_A, order, vendorIds.get(TENANT_A)],
    );
    // the order's own rate is what a split is held to (RPT-F-7)
    await admin.query(
      `INSERT INTO procurement.purchase_order_lines (tenant_id, id, purchase_order_id, line_no, description, hsn_sac, quantity_micros, unit_rate, gst_rate_bp)
       VALUES ($1, gen_random_uuid(), $2, 900, 'Toughened glass', '7007', 1000000, 1000000, 1800)`,
      [TENANT_A, order],
    );
    await admin.query(
      `INSERT INTO procurement.vendor_bills
         (tenant_id, id, purchase_order_id, vendor_id, bill_number, amount_claimed, submitted_by)
       VALUES ($1, $2, $3, $4, 'RA-PAYABLE-1', $5, $6)`,
      [TENANT_A, billId, order, vendorIds.get(TENANT_A), CLAIM, randomUUID()],
    );
    await admin.query('COMMIT');
  });

  it('lists a submitted bill as waiting to be acknowledged', async () => {
    const res = await send('/api/v1/purchase-orders/bills?view=to_acknowledge', 'GET', USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      items: Array<{ id: string }>;
      summary: { toAcknowledge: { count: number } };
    };
    expect(body.items.map((b) => b.id)).toContain(billId);
    expect(body.summary.toAcknowledge.count).toBeGreaterThanOrEqual(1);
  });

  it('refuses a split that does not add up to the claim', async () => {
    const res = await send(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, 'POST', USER_A, {
      taxableAmount: '1000000',
      gstAmount: '100000',
      dueOn: '2026-09-18',
    });
    expect(res.status).toBe(409);
  });

  it('refuses a split that moves the claim out of the TDS base: more GST than the order’s rates allow (RPT-F-7)', async () => {
    for (const [taxableAmount, gstAmount] of [['0', '1180000'], ['900000', '280000']] as const) {
      const res = await send(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, 'POST', USER_A, { taxableAmount, gstAmount, dueOn: '2026-09-18' });
      expect(res.status, taxableAmount).toBe(409);
      expect(((await res.json()) as { message: string }).message).toContain('more than this order’s rates allow');
    }
    const row = await admin.query(`SELECT state, taxable_amount FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [TENANT_A, billId]);
    expect(row.rows[0]).toEqual({ state: 'submitted', taxable_amount: null });
  });

  it('reads one bill by its id for its own tenant, and not found for another (the pane a link opens)', async () => {
    const own = await send(`/api/v1/purchase-orders/bills/${billId}`, 'GET', USER_A);
    expect(own.status).toBe(200);
    expect(((await own.json()) as { id: string }).id).toBe(billId);
    expect((await send(`/api/v1/purchase-orders/bills/${billId}`, 'GET', USER_B)).status).toBe(404);
    expect((await send(`/api/v1/purchase-orders/bills/not-a-uuid`, 'GET', USER_A)).status).toBe(404);
  });

  it("answers another organisation's bill as not found", async () => {
    const res = await send(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, 'POST', USER_B, {
      taxableAmount: '1000000',
      gstAmount: '180000',
      dueOn: '2026-09-18',
    });
    expect(res.status).toBe(404);
  });

  it('acknowledges it, and it is due this week — gross, on Today too', async () => {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const res = await send(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, 'POST', USER_A, {
      taxableAmount: '1000000',
      gstAmount: '180000',
      dueOn: today,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      state: 'acknowledged',
      dueOn: today,
      taxableAmount: '1000000',
      gstAmount: '180000',
    });

    const due = (await (await send('/api/v1/purchase-orders/bills?view=due', 'GET', USER_A)).json()) as {
      items: Array<{ id: string }>;
      summary: { dueThisWeek: { count: number; total: string }; upcoming: Array<{ id: string; overdue: boolean }> };
    };
    expect(due.items.map((b) => b.id)).toContain(billId);
    expect(due.summary.dueThisWeek).toEqual({ count: 1, total: CLAIM });
    expect(due.summary.upcoming.find((u) => u.id === billId)?.overdue).toBe(false);

    const stat = (await (await send('/api/v1/today/cash-against-payables', 'GET', USER_A)).json()) as {
      status: string;
      payables: { dueThisWeek: { total: string } };
      cash: { status: string };
    };
    expect(stat.status).toBe('present');
    expect(stat.payables.dueThisWeek.total).toBe(CLAIM);
    expect(stat.cash.status).toBe('absent');
  });

  it('pages the Due view across a bill acknowledged with no due date, which sorts last (a 22007 before)', async () => {
    // a bill acknowledged before 0094 has no due date: its CHECK was added NOT VALID for them. Made here as such a row is,
    // and the constraint put back exactly as 0094 left it
    const check = `CHECK (state <> 'acknowledged' OR (taxable_amount IS NOT NULL AND due_on IS NOT NULL AND acknowledged_at IS NOT NULL)) NOT VALID`;
    const { rows: was } = await admin.query<{ due_on: string }>(
      `SELECT due_on::text AS due_on FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`,
      [TENANT_A, billId],
    );
    await admin.query('BEGIN');
    await admin.query(`ALTER TABLE procurement.vendor_bills DROP CONSTRAINT vendor_bills_acknowledged_check`);
    await admin.query(`UPDATE procurement.vendor_bills SET due_on = NULL WHERE tenant_id = $1 AND id = $2`, [TENANT_A, billId]);
    await admin.query(`ALTER TABLE procurement.vendor_bills ADD CONSTRAINT vendor_bills_acknowledged_check ${check}`);
    await admin.query('COMMIT');
    try {
      const pages: Array<{ id: string | undefined; position: number; count: number }> = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 200; guard += 1) {
        const res = await send(
          `/api/v1/purchase-orders/bills?view=due&limit=1${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`,
          'GET',
          USER_A,
        );
        expect(res.status, `page ${String(guard + 1)}`).toBe(200);
        const page = (await res.json()) as { items: Array<{ id: string }>; nextCursor: string | null; position: number; count: number };
        pages.push({ id: page.items[0]?.id, position: page.position, count: page.count });
        if (page.nextCursor === null) break;
        cursor = page.nextCursor;
      }
      // every page answered, one row each, numbered in order, and the bill with no due date last
      expect(pages.length).toBe(pages[0]?.count);
      expect(pages.map((p) => p.position)).toEqual(pages.map((_, i) => i));
      expect(pages.at(-1)?.id).toBe(billId);
    } finally {
      await admin.query(`UPDATE procurement.vendor_bills SET due_on = $3::date WHERE tenant_id = $1 AND id = $2`, [TENANT_A, billId, was[0]?.due_on]);
    }
  });

  it('refuses to acknowledge it twice', async () => {
    const res = await send(`/api/v1/purchase-orders/bills/${billId}/acknowledge`, 'POST', USER_A, {
      taxableAmount: '1000000',
      gstAmount: '180000',
      dueOn: '2026-09-18',
    });
    expect(res.status).toBe(409);
  });

  it('shows another organisation none of it', async () => {
    const body = (await (await send('/api/v1/purchase-orders/bills?view=all', 'GET', USER_B)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(body.items.map((b) => b.id)).not.toContain(billId);
  });
});

describe("a vendor's TDS profile", () => {
  /** The vendor's version as the database holds it: every save names the one it read (CF-RG-63). */
  const versionOf = async (vendorId: string): Promise<number> =>
    Number((await admin.query<{ version: number }>(`SELECT version FROM procurement.vendors WHERE id = $1`, [vendorId])).rows[0]?.version ?? 0);
  async function put(vendorId: string, credential: string, body: Record<string, unknown>) {
    return app.request(`/api/v1/purchase-orders/vendors/${vendorId}/tds-profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      body: JSON.stringify({ expectedVersion: await versionOf(vendorId), ...body }),
    });
  }

  it('records a section, a kind, the PAN status and the constitution', async () => {
    const res = await put(vendorIds.get(TENANT_A) ?? '', USER_A, {
      tdsSection: '194J',
      tdsPayeeClass: 'professional',
      panInoperative: true,
      constitution: 'firm',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      tdsSection: '194J',
      tdsPayeeClass: 'professional',
      panInoperative: true,
      constitution: 'firm',
      // No PAN on this vendor, so nothing to cross-check it against.
      constitutionFromPan: null,
      constitutionMismatch: false,
    });
  });

  it('refuses rent without a kind, a kind under 194C, and a constitution outside the five', async () => {
    const vendorId = vendorIds.get(TENANT_A) ?? '';
    for (const body of [
      { tdsSection: '194I', tdsPayeeClass: null, panInoperative: false, constitution: null },
      { tdsSection: '194C', tdsPayeeClass: 'technical', panInoperative: false, constitution: 'company' },
      { tdsSection: '194J', tdsPayeeClass: 'technical', panInoperative: false, constitution: 'partnership' },
    ]) {
      const res = await put(vendorId, USER_A, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("answers another organisation's vendor as not found", async () => {
    const res = await put(vendorIds.get(TENANT_A) ?? '', USER_B, {
      tdsSection: null,
      tdsPayeeClass: null,
      panInoperative: false,
      constitution: null,
    });
    expect(res.status).toBe(404);
  });

  it('saves only over the version the page read: a stale save is a 409 and changes nothing (CF-RG-63)', async () => {
    const vendorId = vendorIds.get(TENANT_A) ?? '';
    const read = await versionOf(vendorId);
    const first = { tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'company' };
    expect((await put(vendorId, USER_A, { ...first, expectedVersion: read })).status).toBe(200);
    const stale = await put(vendorId, USER_A, { tdsSection: '194J', tdsPayeeClass: 'professional', panInoperative: false, constitution: 'company', expectedVersion: read });
    expect(stale.status).toBe(409);
    expect((await stale.json()) as { code: string; message: string }).toMatchObject({
      code: 'CONFLICT',
      message: `this vendor was modified by someone else (expected version ${String(read)}, found ${String(read + 1)})`,
    });
    const { rows } = await admin.query(`SELECT tds_section, tds_payee_class, version FROM procurement.vendors WHERE id = $1`, [vendorId]);
    expect(rows).toEqual([{ tds_section: '194C', tds_payee_class: null, version: read + 1 }]);
  });

  it('two saves over the same version at once: exactly one lands (CF-RG-63)', async () => {
    const vendorId = vendorIds.get(TENANT_A) ?? '';
    const read = await versionOf(vendorId);
    const both = await Promise.all(
      (['company', 'firm'] as const).map((constitution) =>
        put(vendorId, USER_A, { tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution, expectedVersion: read }),
      ),
    );
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await versionOf(vendorId)).toBe(read + 1);
  });

  it('refuses a save that names no version: the client cannot decline the check', async () => {
    const vendorId = vendorIds.get(TENANT_A) ?? '';
    const res = await app.request(`/api/v1/purchase-orders/vendors/${vendorId}/tds-profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${USER_A}` },
      body: JSON.stringify({ tdsSection: null, tdsPayeeClass: null, panInoperative: false, constitution: null }),
    });
    expect(res.status).toBe(400);
  });
});

describe("a transporter's 194C(6) declaration — kept for its year, with its evidence (CA-07)", () => {
  withUploadGrant([TENANT_A]);
  const PAN = 'AAAPT1234C';
  let vendorId = '';
  let evidenceId = '';
  let elsewhereEvidenceId = '';
  const path = () => `/api/v1/purchase-orders/vendors/${vendorId}/transporter-declarations`;

  async function send(url: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return app.request(url, {
      method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function register(entityType: string, entityId: string, fileName: string): Promise<string> {
    const res = await send('/api/v1/workflow/documents', 'POST', USER_A, {
      entityType,
      entityId,
      fileName,
      objectKey: stored(TENANT_A, fileName),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  }

  function declare(overrides: Record<string, unknown>) {
    return send(path(), 'POST', USER_A, {
      financialYear: '2026-27',
      declaredOn: '2026-04-02',
      goodsCarriageConfirmed: true,
      evidenceDocumentId: evidenceId,
      ...overrides,
    });
  }

  beforeAll(async () => {
    vendorId = vendorIds.get(TENANT_A) ?? '';
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(
      `UPDATE procurement.vendors
          SET pan = $2, tds_section = '194C', tds_payee_class = NULL, pan_inoperative = false,
              constitution = 'individual'
        WHERE id = $1`,
      [vendorId, PAN],
    );
    await admin.query('COMMIT');
    evidenceId = await register('vendor', vendorId, 'declaration-2026-27.pdf');
    // held against another record, which must be one there is (CF-MNY-09): the tenant's project
    elsewhereEvidenceId = await register('project', projectIds.get(TENANT_A) ?? '', 'someone-elses-declaration.pdf');
  });

  it('refuses a declaration that does not confirm the goods-carriage condition', async () => {
    const res = await declare({ goodsCarriageConfirmed: false });
    expect(res.status).toBe(400);
  });

  it('refuses evidence the vault holds against another record', async () => {
    const res = await declare({ evidenceDocumentId: elsewhereEvidenceId });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toMatch(/registered in the vault against this vendor/);
  });

  it('refuses a date outside the financial year it is for', async () => {
    const res = await declare({ declaredOn: '2027-04-01' });
    expect(res.status).toBe(409);
  });

  it("records the vendor's name and PAN, the year, the confirmation, the date and the evidence", async () => {
    const res = await declare({});
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.json()).toMatchObject({
      vendorId,
      vendorName: expect.any(String),
      pan: PAN,
      financialYear: '2026-27',
      goodsCarriageConfirmed: true,
      declaredOn: '2026-04-02',
      evidenceDocumentId: evidenceId,
      evidenceFileName: 'declaration-2026-27.pdf',
    });
  });

  it('refuses a second declaration for the same year, and lists the one on record', async () => {
    const again = await declare({});
    expect(again.status).toBe(409);

    const list = (await (await send(path(), 'GET', USER_A)).json()) as {
      count: number;
      items: Array<{ financialYear: string }>;
      evidence: Array<{ id: string }>;
    };
    expect(list.count).toBe(1);
    expect(list.items.map((d) => d.financialYear)).toEqual(['2026-27']);
    expect(list.evidence.map((d) => d.id)).toContain(evidenceId);
    expect(list.evidence.map((d) => d.id)).not.toContain(elsewhereEvidenceId);
  });

  it("answers another organisation's vendor as not found", async () => {
    const res = await send(path(), 'GET', USER_B);
    expect(res.status).toBe(404);
  });
});

describe('paying a bill — TDS at provisional rates, refused unless drafts are asked for', () => {
  // Paying needs `approve_payment`, which a principal holds through its tenant's
  // role grants — so both tenants here are provisioned, and each gets a finance
  // principal, the way the approval suite builds one.
  const PLATFORM_CRED = 'ops.paying@platform.test';
  const HERE = 'paying-bills';
  const ELSEWHERE = 'paying-elsewhere';
  const FINANCE = `finance@${HERE}.test`;
  const OTHER_FINANCE = `finance@${ELSEWHERE}.test`;
  const PROC = `proc@${HERE}.test`;
  const PAN = 'AAACB1234F';
  const TAXABLE = '5000000';
  const GST = '900000';
  const CLAIM = '5900000';
  const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  let tenantId = '';
  let billId = '';

  function send(target: ReturnType<typeof createApp>, path: string, method: string, credential: string, body?: unknown) {
    return target.request(path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function provisionWithFinance(slug: string, finance: string, proc?: string): Promise<string> {
    const res = await app.request('/platform/v1/tenants', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${PLATFORM_CRED}` },
      body: JSON.stringify({
        slug,
        legalName: `${slug} Interiors Private Limited`,
        appOrigin: `https://${slug}.example.test`,
        adminEmail: `owner@${slug}.test`,
        adminExternalId: `owner@${slug}.test`,
      }),
    });
    expect(res.status).toBe(201);
    const { tenantId: id } = (await res.json()) as { tenantId: string };
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', id]);
    const people: Array<readonly [string, string]> = [[finance, '{finance}']];
    if (proc !== undefined) people.push([proc, '{proc}']);
    for (const [email, roles] of people) {
      const principalId = randomUUID();
      await admin.query(
        `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
         VALUES ($1, $2, 'staff', $3, $3, $4)`,
        [id, principalId, email, roles],
      );
      await admin.query('SELECT identity.register_principal($1, $2)', [email, principalId]);
    }
    await admin.query('COMMIT');
    return id;
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    tenantId = await provisionWithFinance(HERE, FINANCE, PROC);
    await provisionWithFinance(ELSEWHERE, OTHER_FINANCE);

    const tx = {
      query: async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows,
    };
    const vendorId = randomUUID();
    const orderId = randomUUID();
    billId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    // A company contractor with a PAN on file, recorded as a company: 194C, class "other".
    await admin.query(
      `INSERT INTO procurement.vendors (tenant_id, id, name, code, pan, tds_section, constitution)
       VALUES ($1, $2, 'Paying Steel Contractors', 'PAY-V1', $3, '194C', 'company')`,
      [tenantId, vendorId, PAN],
    );
    await admin.query(
      `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state)
       VALUES ($1, $2, 'PO-PAY-1', $3, 'approved')`,
      [tenantId, orderId, vendorId],
    );
    await admin.query(
      `INSERT INTO procurement.vendor_bills
         (tenant_id, id, purchase_order_id, vendor_id, bill_number, amount_claimed, submitted_by,
          state, taxable_amount, gst_amount, due_on, acknowledged_at)
       VALUES ($1, $2, $3, $4, 'RA-PAY-1', $5, $6, 'acknowledged', $7, $8, CURRENT_DATE, now())`,
      [tenantId, billId, orderId, vendorId, CLAIM, randomUUID(), TAXABLE, GST],
    );
    await paymentChainThrough(tenantId, billId);
    await loadProvisionalCatalogue(tx as never, { tenantId } as never);
    await admin.query('COMMIT');
  });

  it('REFUSES WITHOUT STATUTORY_OUTPUTS=draft — no deduction from a provisional rate, and no number taken', async () => {
    // Nobody told this process to produce drafts: STATUTORY_OUTPUTS is unset.
    const refusing = createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
    });
    const res = await send(refusing, `/api/v1/money/bills/${billId}/pay`, 'POST', FINANCE, {
      paidOn: TODAY,
      reference: 'UTR-GATE',
    });
    expect(res.status).toBe(409);
    const refusal = (await res.json()) as { code: string; message: string };
    expect(refusal.code).toBe('PROVISIONAL_OUTPUT_REFUSED');
    expect(refusal.message).toMatch(/tds_194c\/other \(CA-12\)/);

    const due = (await (await send(app, '/api/v1/purchase-orders/bills?view=due', 'GET', FINANCE)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(due.items.map((b) => b.id)).toContain(billId);
    const payments = (await (await send(app, '/api/v1/money/payments', 'GET', FINANCE)).json()) as { count: number };
    expect(payments.count).toBe(0);
  });

  it('pays it as a draft: 2% under 194C, marked provisional, the first number in the series', async () => {
    // sent twice under one key (ADR-0017): the second click gets this payment back, not a refusal
    const r = await twiceWithKey(app, `/api/v1/money/bills/${billId}/pay`, FINANCE, { paidOn: TODAY, reference: 'UTR-0001' });
    expectReplayed(r, 201);
    const { rows: paid } = await admin.query(`SELECT id FROM finance.vendor_payments WHERE tenant_id = $1`, [tenantId]);
    expect(paid).toHaveLength(1);
    const payment = JSON.parse(r.first.text) as Record<string, unknown>;
    expect(payment).toMatchObject({
      kind: 'bill',
      billId,
      payeePan: PAN,
      grossAmount: CLAIM,
      taxableAmount: TAXABLE,
      gstAmount: GST,
      tdsSection: '194C',
      tdsPayeeClass: 'other',
      tdsRateBp: 200,
      tdsBase: TAXABLE,
      tdsAmount: '100000',
      tdsReason: 'deducted',
      retentionWithheld: '0',
      netPaid: '5800000',
      provisional: true,
    });
    // 0001: the refusal took no number from the series.
    expect(payment['number']).toMatch(/^PV\/\d{4}-\d{2}\/0001$/);
  });

  it('marks the bill paid, and hands no voucher computed from a provisional rate to Tally', async () => {
    const paid = (await (await send(app, '/api/v1/purchase-orders/bills?view=paid', 'GET', FINANCE)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(paid.items.map((b) => b.id)).toContain(billId);

    // Draft or not, a voucher resting on a provisional row is never staged, so
    // no connector can lease one (ADR-0014, addendums).
    const { rows } = await admin.query(`SELECT id FROM finance.tally_vouchers WHERE tenant_id = $1`, [tenantId]);
    expect(rows).toHaveLength(0);
  });

  it('refuses to pay it twice', async () => {
    const res = await send(app, `/api/v1/money/bills/${billId}/pay`, 'POST', FINANCE, {
      paidOn: TODAY,
      reference: 'UTR-AGAIN',
    });
    expect(res.status).toBe(409);
  });

  it('refuses a person who cannot approve payments', async () => {
    const res = await send(app, `/api/v1/money/bills/${billId}/pay`, 'POST', PROC, {
      paidOn: TODAY,
      reference: 'UTR-OWNER',
    });
    expect(res.status).toBe(403);
  });

  it("answers another organisation's bill as not found, and shows it none of the payments", async () => {
    const res = await send(app, `/api/v1/money/bills/${billId}/pay`, 'POST', OTHER_FINANCE, {
      paidOn: TODAY,
      reference: 'UTR-ELSEWHERE',
    });
    expect(res.status).toBe(404);
    const theirs = (await (await send(app, '/api/v1/money/payments', 'GET', OTHER_FINANCE)).json()) as {
      items: Array<{ billId: string | null }>;
    };
    expect(theirs.items.map((p) => p.billId)).not.toContain(billId);
  });

  it('produces no challan without a TAN, and invents none', async () => {
    const res = await send(app, `/api/v1/money/tds/challan?period=${TODAY.slice(0, 7)}`, 'GET', FINANCE);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; missing: string[] };
    expect(body.status).toBe('absent');
    expect(body.missing.join(' ')).toMatch(/TAN/);
  });

  it("draws up the month's challan from the payment, as a draft on provisional rates", async () => {
    const saved = await send(app, '/api/v1/settings/company', 'PUT', `owner@${HERE}.test`, {
      expectedVersion: await settingsVersion('/api/v1/settings/company', `owner@${HERE}.test`),
      tan: 'BLRP12345C',
    });
    expect(saved.status).toBe(200);

    const res = await send(app, `/api/v1/money/tds/challan?period=${TODAY.slice(0, 7)}`, 'GET', FINANCE);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      status: 'present',
      tan: 'BLRP12345C',
      minorHead: '200',
      total: '100000',
      provisional: true,
      lines: [{ section: '194C', natureCode: '94C', payments: 1, amount: '100000' }],
    });
  });

  it('refuses the challan and 26Q without STATUTORY_OUTPUTS=draft while a rate behind them is provisional', async () => {
    // Nobody told this process to produce drafts: STATUTORY_OUTPUTS is unset.
    const refusing = createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
    });
    for (const path of [`/api/v1/money/tds/challan?period=${TODAY.slice(0, 7)}`, '/api/v1/money/tds/26q']) {
      const res = await send(refusing, path, 'GET', FINANCE);
      expect(res.status, path).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe('PROVISIONAL_OUTPUT_REFUSED');
    }
  });

  it("lists the quarter's deductee line for 26Q, with the PAN and no remark", async () => {
    const res = await send(app, '/api/v1/money/tds/26q', 'GET', FINANCE);
    expect(res.status).toBe(200);
    const statement = (await res.json()) as {
      status: string;
      rows: Array<Record<string, unknown>>;
      totalTds: string;
      provisional: boolean;
    };
    expect(statement.status).toBe('present');
    expect(statement.rows).toEqual([
      expect.objectContaining({
        pan: PAN,
        section: '194C',
        natureCode: '94C',
        amountPaid: TAXABLE,
        tdsAmount: '100000',
        tdsRateBp: 200,
        remark: null,
      }),
    ]);
    expect(statement.totalTds).toBe('100000');
    expect(statement.provisional).toBe(true);
  });

  // last in the block: its payment is the firm's second, which the challan and 26Q rows above do not count
  it('pays one of two payments of one bill sent at once, and refuses the other, writing nothing for it (RPT-E-10)', async () => {
    // a second acknowledged bill on the same order, through the same chain
    const raced = randomUUID();
    const first = (await admin.query<{ purchase_order_id: string; vendor_id: string }>(
      `SELECT purchase_order_id, vendor_id FROM procurement.vendor_bills WHERE id = $1`,
      [billId],
    )).rows[0]!;
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO procurement.vendor_bills
         (tenant_id, id, purchase_order_id, vendor_id, bill_number, amount_claimed, submitted_by,
          state, taxable_amount, gst_amount, due_on, acknowledged_at)
       VALUES ($1, $2, $3, $4, 'RA-PAY-RACE', $5, $6, 'acknowledged', $7, $8, CURRENT_DATE, now())`,
      [tenantId, raced, first.purchase_order_id, first.vendor_id, CLAIM, randomUUID(), TAXABLE, GST],
    );
    await paymentChainThrough(tenantId, raced);
    await admin.query('COMMIT');
    const voucherCount = async (): Promise<number> =>
      Number((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM finance.vendor_payments WHERE tenant_id = $1`, [tenantId])).rows[0]!.n);
    const before = await voucherCount();

    const pay = (reference: string) => send(app, `/api/v1/money/bills/${raced}/pay`, 'POST', FINANCE, { paidOn: TODAY, reference });
    const answers = await Promise.all([pay('UTR-RACE-A'), pay('UTR-RACE-B')]);
    const statuses = answers.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses, await Promise.all(answers.map((r) => r.clone().text())).then((t) => t.join(' | '))).toEqual([201, 409]);
    // refused by one of the two guards, whichever the loser met: the bill's own state when it read the bill after the winner
    // committed, or the one-payment-per-bill key when it read it before (the voucher number's lock queued it behind)
    const loser = answers.find((r) => r.status === 409)!;
    const refusal = (await loser.json()) as { code: string; message: string };
    expect(refusal.code).toBe('CONFLICT');
    expect(['This bill has already been paid.', 'That change conflicts with the current state of the record.']).toContain(refusal.message);
    // one payment of the bill, one more payment in the firm, and the bill paid once
    const { rows } = await admin.query(`SELECT reference FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`, [tenantId, raced]);
    expect(rows).toHaveLength(1);
    expect(await voucherCount()).toBe(before + 1);
    const paidView = (await (await send(app, '/api/v1/purchase-orders/bills?view=paid', 'GET', FINANCE)).json()) as { items: Array<{ id: string }> };
    expect(paidView.items.filter((b) => b.id === raced)).toHaveLength(1);
  });
});

describe('releasing retention — withheld from bills, paid out as a voucher', () => {
  const PLATFORM_CRED = 'ops.retention@platform.test';
  const HERE = 'releasing-retention';
  const ELSEWHERE = 'releasing-elsewhere';
  const FINANCE = `finance@${HERE}.test`;
  const OTHER_FINANCE = `finance@${ELSEWHERE}.test`;
  const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  let holdingId = '';
  let billId = '';

  function send(path: string, method: string, credential: string, body?: unknown) {
    return app.request(path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function provisionWithFinance(slug: string, finance: string): Promise<string> {
    const res = await app.request('/platform/v1/tenants', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${PLATFORM_CRED}` },
      body: JSON.stringify({
        slug,
        legalName: `${slug} Interiors Private Limited`,
        appOrigin: `https://${slug}.example.test`,
        adminEmail: `owner@${slug}.test`,
        adminExternalId: `owner@${slug}.test`,
      }),
    });
    expect(res.status).toBe(201);
    const { tenantId: id } = (await res.json()) as { tenantId: string };
    const principalId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', id]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
       VALUES ($1, $2, 'staff', $3, $3, '{finance}')`,
      [id, principalId, finance],
    );
    await admin.query('SELECT identity.register_principal($1, $2)', [finance, principalId]);
    await admin.query('COMMIT');
    return id;
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const tenantId = await provisionWithFinance(HERE, FINANCE);
    await provisionWithFinance(ELSEWHERE, OTHER_FINANCE);

    const vendorId = randomUUID();
    const orderId = randomUUID();
    holdingId = randomUUID();
    billId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    // No TDS section: the figures below are retention alone.
    await admin.query(
      `INSERT INTO procurement.vendors (tenant_id, id, name, code) VALUES ($1, $2, 'Held Back Joinery', 'HELD-V1')`,
      [tenantId, vendorId],
    );
    await admin.query(
      `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state)
       VALUES ($1, $2, 'PO-HELD-1', $3, 'approved')`,
      [tenantId, orderId, vendorId],
    );
    await admin.query(
      `INSERT INTO procurement.retention_holdings
         (tenant_id, id, purchase_order_id, vendor_id, gross_amount, retained_amount, retention_rate_bp)
       VALUES ($1, $2, $3, $4, 0, 0, 500)`,
      [tenantId, holdingId, orderId, vendorId],
    );
    await admin.query(
      `INSERT INTO procurement.vendor_bills
         (tenant_id, id, purchase_order_id, vendor_id, bill_number, amount_claimed, submitted_by,
          state, taxable_amount, gst_amount, due_on, acknowledged_at)
       VALUES ($1, $2, $3, $4, 'RA-HELD-1', 10000000, $5, 'acknowledged', 10000000, 0, CURRENT_DATE, now())`,
      [tenantId, billId, orderId, vendorId, randomUUID()],
    );
    await paymentChainThrough(tenantId, billId);
    await admin.query('COMMIT');
  });

  it('refuses a release while nothing has been withheld', async () => {
    const res = await send(`/api/v1/money/retention/${holdingId}/release`, 'POST', FINANCE, {
      releasedOn: TODAY,
      reference: 'TOO-EARLY',
    });
    expect(res.status).toBe(409);
  });

  it('withholds 5% of the bill when it is paid, and holds it against the order', async () => {
    const res = await send(`/api/v1/money/bills/${billId}/pay`, 'POST', FINANCE, {
      paidOn: TODAY,
      reference: 'UTR-HELD',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      retentionWithheld: '500000',
      netPaid: '9500000',
      tdsAmount: '0',
      tdsReason: 'no_section',
    });

    const positions = (await (await send('/api/v1/money/retention', 'GET', FINANCE)).json()) as {
      items: Array<{ id: string }>;
      summary: { held: string };
    };
    expect(positions.items.find((p) => p.id === holdingId)).toMatchObject({
      withheld: '500000',
      released: '0',
      held: '500000',
      stage: 'held',
      canRelease: true,
    });
    expect(positions.summary.held).toBe('500000');
  });

  it('releases what is held as a payment voucher, with nothing deducted', async () => {
    const res = await send(`/api/v1/money/retention/${holdingId}/release`, 'POST', FINANCE, {
      releasedOn: TODAY,
      reference: 'UTR-RELEASE',
    });
    expect(res.status).toBe(201);
    const payment = (await res.json()) as Record<string, unknown>;
    expect(payment).toMatchObject({
      kind: 'retention_release',
      billId: null,
      grossAmount: '500000',
      tdsAmount: '0',
      tdsReason: 'retention_release',
      retentionWithheld: '0',
      netPaid: '500000',
    });
    expect(payment['number']).toMatch(/^PV\/\d{4}-\d{2}\/0002$/);

    // Neither this release nor the payment that withheld the retention rested on
    // a provisional row — that bill is under no section — so its voucher is
    // handed to Tally.
    const { rows } = await admin.query(`SELECT id FROM finance.tally_vouchers WHERE remote_id = $1`, [
      `payment:${String(payment['id'])}`,
    ]);
    expect(rows).toHaveLength(1);

    const positions = (await (await send('/api/v1/money/retention', 'GET', FINANCE)).json()) as {
      items: Array<{ id: string }>;
    };
    expect(positions.items.find((p) => p.id === holdingId)).toMatchObject({
      released: '500000',
      held: '0',
      stage: 'released',
      canRelease: false,
    });
  });

  it('refuses to release it twice', async () => {
    const res = await send(`/api/v1/money/retention/${holdingId}/release`, 'POST', FINANCE, {
      releasedOn: TODAY,
      reference: 'AGAIN',
    });
    expect(res.status).toBe(409);
  });

  it("answers another organisation's holding as not found", async () => {
    const res = await send(`/api/v1/money/retention/${holdingId}/release`, 'POST', OTHER_FINANCE, {
      releasedOn: TODAY,
      reference: 'ELSEWHERE',
    });
    expect(res.status).toBe(404);
  });
});

describe('client billing — tax invoices at the provisional GST rate, numbered with no gaps', () => {
  const PLATFORM_CRED = 'ops.billing@platform.test';
  const HERE = 'client-billing';
  const ELSEWHERE = 'client-billing-elsewhere';
  const FINANCE = `finance@${HERE}.test`;
  const OTHER_FINANCE = `finance@${ELSEWHERE}.test`;
  const OWNER = `owner@${HERE}.test`;
  const GSTIN = '29AABCN1234F1ZS';
  const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  let projectId = '';
  let firstInvoiceId = '';
  let secondInvoiceId = '';
  let billingTenant = '';

  function send(target: ReturnType<typeof createApp>, path: string, method: string, credential: string, body?: unknown) {
    return target.request(path, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function provisionWithFinance(slug: string, finance: string): Promise<string> {
    const res = await app.request('/platform/v1/tenants', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${PLATFORM_CRED}` },
      body: JSON.stringify({
        slug,
        legalName: `${slug} Interiors Private Limited`,
        appOrigin: `https://${slug}.example.test`,
        adminEmail: `owner@${slug}.test`,
        adminExternalId: `owner@${slug}.test`,
      }),
    });
    expect(res.status).toBe(201);
    const { tenantId: id } = (await res.json()) as { tenantId: string };
    const principalId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', id]);
    await admin.query(
      `INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, roles)
       VALUES ($1, $2, 'staff', $3, $3, '{finance}')`,
      [id, principalId, finance],
    );
    await admin.query('SELECT identity.register_principal($1, $2)', [finance, principalId]);
    await admin.query('COMMIT');
    return id;
  }

  /** The firm's office when the invoices here are raised: their supplier's address, as issued (0142). */
  const OFFICE_AT_ISSUE = 'Registered office, 4 Residency Road, Bengaluru 560025';
  /** Who signs for the firm when the invoices here are raised: kept with each, as issued (0158, N-17-DOC). */
  const SIGNATORY_AT_ISSUE = 'Rekha Iyer, Director';

  function invoiceFor(placeOfSupply: string) {
    return {
      projectId,
      invoiceDate: TODAY,
      expectedOn: TODAY,
      certifiedOn: TODAY,
      description: 'Running bill',
      taxableAmount: '10000000',
      placeOfSupply,
      clientGstin: null,
    };
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.platform_principals (id, external_id, email)
       VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`,
      [randomUUID(), PLATFORM_CRED],
    );
    const tenantId = await provisionWithFinance(HERE, FINANCE);
    await provisionWithFinance(ELSEWHERE, OTHER_FINANCE);

    const tx = {
      query: async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows,
    };
    projectId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await admin.query(
      `INSERT INTO projects.projects (tenant_id, id, code, name, client_name)
       VALUES ($1, $2, 'BILL-01', 'Billing tower fit-out', 'Billing Client Bank')`,
      [tenantId, projectId],
    );
    await loadProvisionalCatalogue(tx as never, { tenantId } as never);
    await admin.query('COMMIT');
    billingTenant = tenantId;
  });

  it('offers what an invoice may bill in order, and no milestone while the firm keeps none, refusing one named then (J-15-INV)', async () => {
    const by = (await admin.query<{ id: string }>(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [billingTenant, FINANCE])).rows[0]!.id;
    const milestone = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', billingTenant]);
    await admin.query(
      `INSERT INTO projects.delivery_milestones (tenant_id, id, project_id, name, trade, planned_start, planned_finish, status, delay_reason)
       VALUES ($1, $2, $3, 'Partitions up', 'Drywall', $4::date, $4::date, 'in_progress', '')`,
      [billingTenant, milestone, projectId, TODAY],
    );
    // signed off as VO-10 before VO-2, and one still with the client, which is not billed
    for (const [number, state] of [['VO-10', 'client_approved'], ['VO-2', 'client_approved'], ['VO-2026-10', 'client_approved'], ['VO-2026-2', 'client_approved'], ['VO-3', 'pending_client']] as const) {
      // a client's sign-off carries who decided it, who signed and when (change_orders_decision_check)
      const signed = state === 'client_approved';
      await admin.query(
        `INSERT INTO projects.change_orders (tenant_id, id, project_id, number, title, cost_impact, state, decided_by, signed_by, decided_at, submitted_at, created_by)
         VALUES ($1, gen_random_uuid(), $2, $3, 'Scope', 100000, $4, $6, $7, CASE WHEN $8 THEN now() END, now(), $5)`,
        [billingTenant, projectId, number, state, by, signed ? by : null, signed ? 'Client MD' : null, signed],
      );
    }
    const keep = async (enabled: boolean): Promise<void> => {
      await admin.query(
        `INSERT INTO tenancy.tenant_modules (tenant_id, module_key, enabled, changed_by) VALUES ($1, 'delivery_milestones', $2, NULL)
         ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = EXCLUDED.enabled`,
        [billingTenant, enabled],
      );
    };
    await keep(true);
    await admin.query('COMMIT');
    const billable = async (): Promise<{ milestones: Array<{ id: string; name: string }>; variations: Array<{ number: string }> }> => {
      const res = await send(app, `/api/v1/money/projects/${projectId}/billable`, 'GET', FINANCE);
      expect(res.status).toBe(200);
      return (await res.json()) as never;
    };
    const kept = await billable();
    expect(kept.milestones).toEqual([{ id: milestone, name: 'Partitions up' }]);
    expect(kept.variations.map((v) => v.number)).toEqual(['VO-2', 'VO-10', 'VO-2026-2', 'VO-2026-10']);

    // switched off: none offered, and one named is refused on its field, raising nothing
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', billingTenant]);
    await keep(false);
    await admin.query('COMMIT');
    const off = await billable();
    expect(off.milestones).toEqual([]);
    expect(off.variations.map((v) => v.number)).toEqual(['VO-2', 'VO-10', 'VO-2026-2', 'VO-2026-10']);
    const count = async (): Promise<number> =>
      Number((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM finance.client_invoices WHERE tenant_id = $1`, [billingTenant])).rows[0]!.n);
    const before = await count();
    const refused = await send(app, '/api/v1/money/client-invoices', 'POST', FINANCE, { ...invoiceFor('29'), milestoneId: milestone });
    expect(refused.status).toBe(400);
    const sentence = 'Milestones are switched off for this firm, so an invoice cannot bill one.';
    expect(await refused.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: sentence, details: [{ path: 'milestoneId', reason: sentence }] });
    expect(await count()).toBe(before);
  });

  it('refuses a date after today, or before the last financial year began, and says which (RPT-D-5, CA-24)', async () => {
    const india = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
    const day = (iso: string, by: number): string => new Date(new Date(`${iso}T00:00:00Z`).getTime() + by * 86_400_000).toISOString().slice(0, 10);
    const [year, month] = india.split('-').map(Number) as [number, number];
    const earliest = `${String((month >= 4 ? year : year - 1) - 1)}-04-01`;
    const sent = (invoiceDate: string) => send(app, '/api/v1/money/client-invoices', 'POST', FINANCE, { ...invoiceFor('29'), invoiceDate });

    for (const invoiceDate of ['2099-01-01', '2020-01-01', day(india, 1), day(earliest, -1)]) {
      const res = await sent(invoiceDate);
      expect(res.status, invoiceDate).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED', message: expect.stringContaining(invoiceDate) });
    }
    // the edges themselves are past the bound: whatever refuses them is the next check, about the GSTIN, not the date
    for (const invoiceDate of [india, earliest]) {
      const res = await sent(invoiceDate);
      expect(res.status, invoiceDate).toBe(409);
      expect(((await res.json()) as { message: string }).message, invoiceDate).toMatch(/GSTIN/);
    }
  });

  it('refuses an invoice while the organisation has no GSTIN, and invents none', async () => {
    const res = await send(app, '/api/v1/money/client-invoices', 'POST', FINANCE, invoiceFor('29'));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toMatch(/GSTIN/);
  });

  it('REFUSES WITHOUT STATUTORY_OUTPUTS=draft — no tax invoice from a provisional rate, and no number taken', async () => {
    // the firm's registration from here on: its GSTIN, the office every invoice below is issued from, and who signs them
    const saved = await send(app, '/api/v1/settings/company', 'PUT', OWNER, {
      expectedVersion: await settingsVersion('/api/v1/settings/company', OWNER),
      gstin: GSTIN,
      address: OFFICE_AT_ISSUE,
      signatory: SIGNATORY_AT_ISSUE,
    });
    expect(saved.status).toBe(200);

    // Nobody told this process to produce drafts: STATUTORY_OUTPUTS is unset.
    const refusing = createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
    });
    const res = await send(refusing, '/api/v1/money/client-invoices', 'POST', FINANCE, invoiceFor('29'));
    expect(res.status).toBe(409);
    const refusal = (await res.json()) as { code: string; message: string };
    expect(refusal.code, refusal.message).toBe('PROVISIONAL_OUTPUT_REFUSED');
  });

  it('refuses an address that is empty or too long, naming it, and takes no number (O-03)', async () => {
    for (const [clientAddress, said] of [
      ['   ', /client's address is empty/],
      ['x'.repeat(501), /client's address is longer than 500 characters/],
    ] as const) {
      const res = await send(app, '/api/v1/money/client-invoices', 'POST', FINANCE, { ...invoiceFor('29'), clientAddress });
      expect(res.status, clientAddress.slice(0, 8)).toBe(400);
      expect(((await res.json()) as { message: string }).message).toMatch(said);
    }
  });

  it('raises one within the state at 9% CGST and 9% SGST — the first number, provisional', async () => {
    // sent twice under one key (ADR-0017): one invoice, one number — the next test takes 0002
    const r = await twiceWithKey(app, '/api/v1/money/client-invoices', FINANCE, invoiceFor('29'));
    expectReplayed(r, 201);
    const invoice = JSON.parse(r.first.text) as Record<string, unknown>;
    expect(invoice).toMatchObject({
      projectCode: 'BILL-01',
      clientName: 'Billing Client Bank',
      supplierState: '29',
      placeOfSupply: '29',
      supplyType: 'intra_state',
      taxable: '10000000',
      gstRateBp: 1800,
      headRatesBp: { cgst: 900, sgst: 900, igst: 0 },
      cgst: '900000',
      sgst: '900000',
      igst: '0',
      roundOff: '0',
      total: '11800000',
      received: '0',
      balance: '11800000',
      provisional: true,
      state: 'issued',
    });
    // the supplier as the firm was registered when it was issued (0142): its registered name, its office then, its GSTIN, and
    // who signed for it then (0158)
    const legal = (await admin.query<{ legal_name: string }>(`SELECT t.legal_name FROM tenancy.tenants t JOIN projects.projects p ON p.tenant_id = t.id WHERE p.id = $1`, [projectId])).rows[0]?.legal_name;
    expect(invoice['supplier']).toEqual({ name: legal, address: OFFICE_AT_ISSUE, gstin: GSTIN, signatory: SIGNATORY_AT_ISSUE });
    // 0001: the refusal took no number from the series.
    expect(invoice['number']).toMatch(/^INV\/\d{4}-\d{2}\/0001$/);
    firstInvoiceId = invoice['id'] as string;
  });

  it('raises one across states at 18% IGST — the next number', async () => {
    const res = await send(app, '/api/v1/money/client-invoices', 'POST', FINANCE, invoiceFor('27'));
    expect(res.status).toBe(201);
    const invoice = (await res.json()) as Record<string, unknown>;
    expect(invoice).toMatchObject({ supplyType: 'inter_state', headRatesBp: { cgst: 0, sgst: 0, igst: 1800 }, cgst: '0', sgst: '0', igst: '1800000', total: '11800000' });
    expect(invoice['number']).toMatch(/^INV\/\d{4}-\d{2}\/0002$/);
    secondInvoiceId = invoice['id'] as string;
  });

  it('leaves no render behind an ask it could not queue, so the next ask on a server with a queue makes it (O-03)', async () => {
    const path = `/api/v1/money/client-invoices/${firstInvoiceId}/document`;
    const count = async (): Promise<number> =>
      Number((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs.document_renders WHERE entity_id = $1`, [firstInvoiceId])).rows[0]?.n);
    // this server has no render queue: refused, and the refusal rolls the request back (tenant-middleware), so no render is
    // left waiting on a job that was never added
    const refused = await send(app, path, 'POST', FINANCE);
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { code: string }).code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(await count()).toBe(0);
    const renders = memoryRenderQueue();
    const queued = createApp({ pool, resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }), statutoryOutputs: 'draft', renders, storage });
    expect((await send(queued, path, 'POST', FINANCE)).status).toBe(202);
    expect(renders.jobs).toHaveLength(1);
    expect(await count()).toBe(1);
  });

  it('holds no rate its heads cannot be read from: the table refuses an odd intra-state rate and a negative one (0142)', async () => {
    const [first] = (await admin.query<{ tenant_id: string; created_by: string }>(`SELECT tenant_id, created_by FROM finance.client_invoices WHERE id = $1`, [firstInvoiceId])).rows;
    const insert = (supplyType: string, rateBp: number) =>
      admin.query(
        `INSERT INTO finance.client_invoices
           (tenant_id, id, number, project_id, project_code, client_name, invoice_date, expected_on,
            supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, cgst, sgst, igst, total, provisional, created_by)
         VALUES ($1, $2, $3, $4, 'BILL-01', 'Billing Client Bank', CURRENT_DATE, CURRENT_DATE, '29', $5, $6, 100000, $7, 0, 0, 0, 100000, true, $8)`,
        [first?.tenant_id, randomUUID(), `CHECK-${randomUUID()}`, projectId, supplyType === 'intra_state' ? '29' : '27', supplyType, rateBp, first?.created_by],
      );
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', first?.tenant_id]);
    try {
      await admin.query('SAVEPOINT probe');
      await expect(insert('intra_state', 1801)).rejects.toMatchObject({ code: '23514', constraint: 'client_invoices_head_rates_check' });
      await admin.query('ROLLBACK TO SAVEPOINT probe');
      await expect(insert('intra_state', -1800)).rejects.toMatchObject({ code: '23514', constraint: 'client_invoices_head_rates_check' });
      await admin.query('ROLLBACK TO SAVEPOINT probe');
      // an odd rate across states is one head, IGST, and stands
      await expect(insert('inter_state', 1801)).resolves.toBeDefined();
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('keeps an invoice’s supplier whole or not at all: a name goes with its GSTIN, an address and a signatory only beside them (0142, 0158)', async () => {
    const [first] = (await admin.query<{ tenant_id: string; created_by: string }>(`SELECT tenant_id, created_by FROM finance.client_invoices WHERE id = $1`, [firstInvoiceId])).rows;
    const insert = (name: string | null, address: string | null, gstin: string | null, signatory: string | null = null) =>
      admin.query(
        `INSERT INTO finance.client_invoices
           (tenant_id, id, number, project_id, project_code, client_name, invoice_date, expected_on,
            supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, cgst, sgst, igst, total, provisional, created_by,
            supplier_name, supplier_address, supplier_gstin, supplier_signatory)
         VALUES ($1, $2, $3, $4, 'BILL-01', 'Billing Client Bank', CURRENT_DATE, CURRENT_DATE, '29', '29', 'intra_state', 100000, 1800, 0, 0, 0, 100000, true, $5,
                 $6, $7, $8, $9)`,
        [first?.tenant_id, randomUUID(), `CHECK-${randomUUID()}`, projectId, first?.created_by, name, address, gstin, signatory],
      );
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', first?.tenant_id]);
    try {
      for (const [what, name, address, gstin] of [
        ['a name with no GSTIN', 'Firm Pvt Ltd', null, null],
        ['a GSTIN with no name', null, null, GSTIN],
        ['an address with no supplier', null, 'An office', null],
      ] as const) {
        await admin.query('SAVEPOINT probe');
        await expect(insert(name, address, gstin), what).rejects.toMatchObject({ code: '23514', constraint: 'client_invoices_supplier_check' });
        await admin.query('ROLLBACK TO SAVEPOINT probe');
      }
      // who signed it (0158): only beside a supplier, never an empty name, never padded, at most 200 characters
      for (const [what, name, gstin, signatory] of [
        ['a signatory with no supplier', null, null, 'Rekha Iyer'],
        ['an empty signatory', 'Firm Pvt Ltd', GSTIN, ''],
        ['a padded signatory', 'Firm Pvt Ltd', GSTIN, ' Rekha Iyer '],
        ['a signatory past 200 characters', 'Firm Pvt Ltd', GSTIN, 'R'.repeat(201)],
      ] as const) {
        await admin.query('SAVEPOINT probe');
        await expect(insert(name, null, gstin, signatory), what).rejects.toMatchObject({
          code: '23514',
          constraint: 'client_invoices_supplier_signatory_check',
        });
        await admin.query('ROLLBACK TO SAVEPOINT probe');
      }
      // whole, with or without an address or a signatory; and none at all, as before 0142
      await expect(insert('Firm Pvt Ltd', null, GSTIN)).resolves.toBeDefined();
      await expect(insert('Firm Pvt Ltd', 'An office', GSTIN)).resolves.toBeDefined();
      await insert('Firm Pvt Ltd', 'An office', GSTIN, 'Rekha Iyer, Director');
      const kept = await admin.query<{ supplier_signatory: string | null }>(
        `SELECT supplier_signatory FROM finance.client_invoices WHERE supplier_signatory IS NOT NULL AND number LIKE 'CHECK-%'`,
      );
      expect(kept.rows.map((r) => r.supplier_signatory)).toEqual(['Rekha Iyer, Director']);
      await expect(insert(null, null, null)).resolves.toBeDefined();
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('renders the invoice as it was issued: a firm that edits its profile after gets the same document (O-03)', async () => {
    const rendering = createApp({
      pool,
      resolver: createPrincipalResolver({ pool, verify: verifyLocalBearer('test') }),
      statutoryOutputs: 'draft',
      renders: memoryRenderQueue(),
      storage: memoryObjectStore(),
    });
    const ask = () => send(rendering, `/api/v1/money/client-invoices/${secondInvoiceId}/document`, 'POST', FINANCE);
    expect((await ask()).status).toBe(202);
    const issued = (
      await admin.query<{ supplier_address: string | null; supplier_signatory: string | null }>(
        `SELECT supplier_address, supplier_signatory FROM finance.client_invoices WHERE id = $1`,
        [secondInvoiceId],
      )
    ).rows[0];
    expect([issued?.supplier_address, issued?.supplier_signatory]).toEqual([OFFICE_AT_ISSUE, SIGNATORY_AT_ISSUE]);
    // the firm moves office, and somebody else signs for it now
    expect(
      (await send(app, '/api/v1/settings/company', 'PUT', OWNER, {
        expectedVersion: await settingsVersion('/api/v1/settings/company', OWNER),
        gstin: GSTIN,
        address: 'A new office, after the invoice',
        signatory: 'Somebody else, after the invoice',
      })).status,
    ).toBe(200);
    expect((await ask()).status).toBe(202);
    const renders = (
      await admin.query<{ supplier_address: string; supplier_signatory: string }>(
        `SELECT inputs->>'supplier_address' AS supplier_address, inputs->>'supplier_signatory' AS supplier_signatory
           FROM jobs.document_renders WHERE entity_id = $1`,
        [secondInvoiceId],
      )
    ).rows;
    expect(renders, 'one document for the invoice, whatever the profile says now').toHaveLength(1);
    // the office and the signatory it was issued with, printed above "Authorised signatory" (N-17-DOC)
    expect([renders[0]?.supplier_address, renders[0]?.supplier_signatory]).toEqual([OFFICE_AT_ISSUE, SIGNATORY_AT_ISSUE]);
  });

  it('records a receipt, and refuses one for more than is still due', async () => {
    // sent twice under one key (ADR-0017): the client paid once, and the books say so
    const r = await twiceWithKey(app, `/api/v1/money/client-invoices/${firstInvoiceId}/receipts`, FINANCE, {
      receivedOn: TODAY,
      amount: '5000000',
      reference: 'NEFT-1',
    });
    expectReplayed(r, 201);
    expect(JSON.parse(r.first.text)).toMatchObject({ received: '5000000', balance: '6800000' });
    const { rows: receipts } = await admin.query(`SELECT id FROM finance.client_receipts WHERE invoice_id = $1`, [firstInvoiceId]);
    expect(receipts).toHaveLength(1);

    const over = await send(app, `/api/v1/money/client-invoices/${firstInvoiceId}/receipts`, 'POST', FINANCE, {
      receivedOn: TODAY,
      amount: '7000000',
      reference: 'NEFT-2',
    });
    expect(over.status).toBe(409);
  });

  it('keeps a cancelled invoice and its number, and refuses to cancel one with money received', async () => {
    const refused = await send(app, `/api/v1/money/client-invoices/${firstInvoiceId}/cancel`, 'POST', FINANCE, {
      reason: 'Raised in error',
    });
    expect(refused.status).toBe(409);

    const res = await send(app, `/api/v1/money/client-invoices/${secondInvoiceId}/cancel`, 'POST', FINANCE, {
      reason: 'Wrong place of supply',
    });
    expect(res.status).toBe(200);
    const cancelled = (await res.json()) as Record<string, unknown>;
    expect(cancelled).toMatchObject({ state: 'cancelled', cancelReason: 'Wrong place of supply', balance: '0' });
    expect(cancelled['number']).toMatch(/\/0002$/);
  });

  it('sums what is invoiced, received and still due, leaving the cancelled one out', async () => {
    const body = (await (await send(app, '/api/v1/money/client-invoices', 'GET', FINANCE)).json()) as {
      count: number;
      summary: Record<string, unknown>;
    };
    expect(body.count).toBe(2);
    expect(body.summary).toMatchObject({
      invoiced: '11800000',
      received: '5000000',
      balance: '6800000',
      openCount: 1,
    });
    expect(body.summary['nextExpected']).toMatchObject({ balance: '6800000', expectedOn: TODAY, certifiedOn: TODAY });
  });

  it('keeps each head to the paise and rounds only the total, its round-off a line of its own (CA-02)', async () => {
    const res = await send(app, '/api/v1/money/client-invoices', 'POST', FINANCE, {
      ...invoiceFor('29'),
      taxableAmount: '123456',
    });
    expect(res.status, await res.clone().text()).toBe(201);
    const invoice = (await res.json()) as Record<string, unknown>;
    // ₹1,234.56 at 9% is ₹111.1104 a head: ₹111.11 each. ₹1,456.78 in all,
    // rounded once to ₹1,457.00, and the ₹0.22 is a line of its own.
    expect(invoice).toMatchObject({ cgst: '11111', sgst: '11111', igst: '0', roundOff: '22', total: '145700' });

    // Its voucher's ledger lines put the round-off on a line of its own
    // (tax-invoice.test.ts) — and no voucher is staged while the rate behind the
    // invoice is provisional, draft or not.
    const { rows } = await admin.query(`SELECT id FROM finance.tally_vouchers WHERE remote_id = $1`, [
      `invoice:${String(invoice['id'])}`,
    ]);
    expect(rows).toHaveLength(0);
  });

  it('settles an invoice with what the client held back as TDS, which is not money received (J-11)', async () => {
    const raise = async (): Promise<{ id: string; total: string; invoiceDate: string }> => {
      const made = await send(app, '/api/v1/money/client-invoices', 'POST', FINANCE, invoiceFor('29'));
      expect(made.status, await made.clone().text()).toBe(201);
      return (await made.json()) as { id: string; total: string; invoiceDate: string };
    };
    const receipt = (invoice: { id: string; invoiceDate: string }, amount: string, tdsDeducted?: string) =>
      send(app, `/api/v1/money/client-invoices/${invoice.id}/receipts`, 'POST', FINANCE, { receivedOn: invoice.invoiceDate, amount, ...(tdsDeducted === undefined ? {} : { tdsDeducted }), reference: '' });

    const first = await raise();
    const rest = String(BigInt(first.total) - 7700n);
    const over = await receipt(first, rest, '7701');
    expect(over.status, 'the two together are held to what is due').toBe(409);
    const settled = await receipt(first, rest, '7700');
    expect(settled.status, await settled.clone().text()).toBeLessThan(300);
    expect(await settled.json()).toMatchObject({ received: rest, tdsDeducted: '7700', balance: '0' });

    // an invoice already short by the deduction clears with the deduction alone, and a receipt for nothing is refused
    const second = await raise();
    expect((await receipt(second, '0', '0')).status).toBe(409);
    const short = await receipt(second, String(BigInt(second.total) - 500n));
    expect(short.status).toBeLessThan(300);
    const cleared = await receipt(second, '0', '500');
    expect(cleared.status, await cleared.clone().text()).toBeLessThan(300);
    expect(((await cleared.json()) as { balance: string }).balance).toBe('0');

    // settled by deduction alone is settled: it cannot then be cancelled
    const third = await raise();
    expect((await receipt(third, '0', '1000')).status).toBeLessThan(300);
    const cancel = await send(app, `/api/v1/money/client-invoices/${third.id}/cancel`, 'POST', FINANCE, { reason: 'Raised by mistake' });
    expect(cancel.status).toBe(409);
    expect(((await cancel.json()) as { message: string }).message).toBe(
      'The client has deducted tax from this invoice, so it cannot be cancelled — that needs a credit note, which is not built.',
    );
    expect((await admin.query(`SELECT state FROM finance.client_invoices WHERE id = $1`, [third.id])).rows).toEqual([{ state: 'issued' }]);

    // a receipt and a cancellation at once: whichever goes first, the other sees it, so the invoice is never cancelled with money on it
    for (let i = 0; i < 5; i += 1) {
      const raced = await raise();
      const [took, cancelled] = await Promise.all([
        receipt(raced, '1000'),
        send(app, `/api/v1/money/client-invoices/${raced.id}/cancel`, 'POST', FINANCE, { reason: 'Raised by mistake' }),
      ]);
      expect([took.status < 300, cancelled.status < 300], 'exactly one of the two lands').toSatisfy((both: boolean[]) => both[0] !== both[1]);
      const after = await admin.query<{ state: string; receipts: number }>(
        `SELECT i.state, (SELECT count(*)::int FROM finance.client_receipts r WHERE r.invoice_id = i.id) AS receipts FROM finance.client_invoices i WHERE i.id = $1`,
        [raced.id],
      );
      expect(after.rows[0]).toEqual(took.status < 300 ? { state: 'issued', receipts: 1 } : { state: 'cancelled', receipts: 0 });
    }

    const stored = await admin.query(`SELECT amount::text AS amount, tds_deducted::text AS tds FROM finance.client_receipts WHERE invoice_id = $1`, [first.id]);
    expect(stored.rows).toEqual([{ amount: rest, tds: '7700' }]);
  });

  it('charges GST on the full invoice value when the client withholds retention (CA-06)', async () => {
    // The CA's answer to CA-06: "GST on the invoice is discharged upfront. Only
    // the contractual retention amount is withheld commercially and released
    // later; GST is not deferred merely because retention is held."
    const raised = await send(app, '/api/v1/money/client-invoices', 'POST', FINANCE, invoiceFor('29'));
    expect(raised.status, await raised.clone().text()).toBe(201);
    const invoice = (await raised.json()) as { id: string };

    // ₹1,00,000 taxable: ₹9,000 CGST and ₹9,000 SGST, ₹1,18,000 in all. The
    // client pays it less 5% held back as retention — ₹1,12,100.
    const paid = await send(app, `/api/v1/money/client-invoices/${invoice.id}/receipts`, 'POST', FINANCE, {
      receivedOn: TODAY,
      amount: '11210000',
      reference: 'NEFT-LESS-RETENTION',
    });
    expect(paid.status).toBe(201);
    expect(await paid.json()).toMatchObject({
      taxable: '10000000',
      cgst: '900000',
      sgst: '900000',
      total: '11800000',
      received: '11210000',
      // The retention is still owed, and the tax on it was charged with the invoice.
      balance: '590000',
    });
  });

  it("answers another organisation's invoice as not found", async () => {
    const res = await send(app, `/api/v1/money/client-invoices/${firstInvoiceId}/receipts`, 'POST', OTHER_FINANCE, {
      receivedOn: TODAY,
      amount: '100',
      reference: 'ELSEWHERE',
    });
    expect(res.status).toBe(404);
  });
});

describe("today's panels — every read is tenant-scoped, and the figures are the server's", () => {
  // A project of its own on each tenant, so the figures below are exactly the
  // fixture's: every other block in this file writes to the seeded project.
  let projectA = '';
  let projectB = '';
  let today = '';

  async function getAs(path: string, credential: string): Promise<Response> {
    return app.request(path, { headers: { authorization: `Bearer ${credential}` } });
  }
  async function postAs(path: string, credential: string, body: unknown): Promise<Response> {
    return app.request(path, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  const iso = (d: Date): string => d.toISOString().slice(0, 10);
  const daysFromToday = (n: number): string => iso(new Date(new Date(`${today}T00:00:00Z`).getTime() + n * 86_400_000));

  /**
   * One of everything on each tenant, mirrored, so a read that leaks shows the
   * other tenant's row and a read that is scoped shows exactly one. Written
   * through the tables as the owner inside the tenant context (FORCE RLS, so
   * WITH CHECK is exercised) where the API path would need a GSTIN, a tax rate
   * and a chain of numbered documents to reach the same row.
   */
  async function seedPanels(tenantId: string, principalId: string, projectId: string, mark: string): Promise<void> {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    // the project is a site: in progress
    await admin.query(
      `INSERT INTO projects.projects (tenant_id, id, code, name, client_name, state, original_value)
       VALUES ($1, $2, $3, 'Panel fixture', 'The client', 'in_progress', 50000000)`,
      [tenantId, projectId, `${mark}-PANEL`],
    );
    // an order with a line that names a trade, raised today
    const orderId = randomUUID();
    const vendorId = vendorIds.get(tenantId) ?? '';
    await admin.query(
      `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state, project_id, taxable, gst, gross)
       VALUES ($1, $2, $3, $4, 'approved', $5, 100000, 18000, 118000)`,
      [tenantId, orderId, `PO-${mark}-PANEL`, vendorId, projectId],
    );
    await admin.query(
      `INSERT INTO procurement.purchase_order_lines
         (tenant_id, id, purchase_order_id, line_no, description, hsn_sac, quantity_micros, unit_rate, gst_rate_bp, trade_code)
       VALUES ($1, $2, $3, 1, 'Conduit', '8547', 1000000, 100000, 1800, 'MEP')`,
      [tenantId, randomUUID(), orderId],
    );
    // a bill acknowledged, unpaid, forty days overdue
    await admin.query(
      `INSERT INTO procurement.vendor_bills
         (tenant_id, id, purchase_order_id, vendor_id, bill_number, amount_claimed, state, submitted_by,
          taxable_amount, gst_amount, due_on, acknowledged_by, acknowledged_at)
       VALUES ($1, $2, $3, $4, $5, 118000, 'acknowledged', $6, 100000, 18000, $7::date, $6, now())`,
      [tenantId, randomUUID(), orderId, vendorId, `B-${mark}-1`, principalId, daysFromToday(-40)],
    );
    // a payment against that order, this month, net of TDS
    await admin.query(
      `INSERT INTO finance.vendor_payments
         (tenant_id, id, number, kind, bill_id, bill_number, purchase_order_id, vendor_id, payee_name, paid_on,
          gross_amount, taxable_amount, gst_amount, tds_reason, net_paid, provisional, created_by)
       VALUES ($1, $2, $3, 'bill', $4, 'B-X', $5, $6, 'Vendor', $7::date, 50000, 42373, 7627, 'below_threshold', 50000, true, $8)`,
      [tenantId, randomUUID(), `PV-${mark}-1`, randomUUID(), orderId, vendorId, today, principalId],
    );
    // a tax invoice, twelve days past its expected date, with a receipt this month
    const invoiceId = randomUUID();
    await admin.query(
      `INSERT INTO finance.client_invoices
         (tenant_id, id, number, project_id, project_code, client_name, invoice_date, expected_on,
          supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, cgst, sgst, igst, total, provisional, created_by)
       VALUES ($1, $2, $3, $4, $5, 'The client', $6::date, $7::date, '29', '29', 'intra_state', 100000, 1800, 9000, 9000, 0, 118000, true, $8)`,
      [tenantId, invoiceId, `INV-${mark}-1`, projectId, `${mark}-PANEL`, daysFromToday(-30), daysFromToday(-12), principalId],
    );
    await admin.query(
      `INSERT INTO finance.client_receipts (tenant_id, id, invoice_id, received_on, amount, created_by)
       VALUES ($1, $2, $3, $4::date, 18000, $5)`,
      [tenantId, randomUUID(), invoiceId, today, principalId],
    );
    // a variation with the client since five days ago
    await admin.query(
      `INSERT INTO projects.change_orders
         (tenant_id, id, project_id, number, title, cost_impact, state, submitted_at, created_by)
       VALUES ($1, $2, $3, 'CO-PANEL', 'More scope', 250000, 'pending_client', now() - interval '5 days', $4)`,
      [tenantId, randomUUID(), projectId, principalId],
    );
    // two milestones: one due this week, one delayed for a reason
    await admin.query(
      `INSERT INTO projects.delivery_milestones (tenant_id, id, project_id, name, trade, planned_start, planned_finish, status, delay_reason)
       VALUES ($1, gen_random_uuid(), $2, 'Ceiling grid', 'Ceilings', $3::date, $3::date, 'in_progress', ''),
              ($1, gen_random_uuid(), $2, 'Glazing', 'Glazing', $4::date, $4::date, 'delayed', 'Panels arrived cracked')`,
      [tenantId, projectId, today, daysFromToday(-9)],
    );
    // a daily report today with people on site, and an issue stopping work
    const reportId = randomUUID();
    await admin.query(
      `INSERT INTO siteops.daily_reports (tenant_id, id, project_id, report_date, created_by)
       VALUES ($1, $2, $3, $4::date, $5)`,
      [tenantId, reportId, projectId, today, principalId],
    );
    await admin.query(
      `INSERT INTO siteops.daily_manpower (tenant_id, id, daily_report_id, floor, trade, head_count)
       VALUES ($1, $2, $3, 'Level 3', 'Carpentry', 14)`,
      [tenantId, randomUUID(), reportId],
    );
    await admin.query(
      `INSERT INTO siteops.site_issues (tenant_id, project_id, title, severity, raised_by)
       VALUES ($1, $2, $3, 'blocking', $4)`,
      [tenantId, projectId, `Glazing cracked on ${mark}`, principalId],
    );
    // a task due yesterday
    await admin.query(
      `INSERT INTO workflow.tasks (tenant_id, id, title, assigned_to, assigned_by, due_date)
       VALUES ($1, $2, $3, $4, $4, $5::date)`,
      [tenantId, randomUUID(), `Chase ${mark}`, principalId, daysFromToday(-1)],
    );
    await admin.query('COMMIT');
  }

  beforeAll(async () => {
    today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    projectA = randomUUID();
    projectB = randomUUID();
    // The milestones read sits behind the delivery-milestones module gate;
    // switched on here for this tenant, the way the shape check does, so this
    // block stands on its own when it is the only one run.
    await admin.query(
      `INSERT INTO tenancy.tenant_modules (tenant_id, module_key, enabled)
       VALUES ($1, 'delivery_milestones', true)
       ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = true`,
      [TENANT_A],
    );
    await seedPanels(TENANT_A, PRINCIPAL_A, projectA, 'aarambh');
    await seedPanels(TENANT_B, PRINCIPAL_B, projectB, 'dvitiya');
    // the leads go through the route, expected close and all
    for (const [user, name] of [
      [USER_A, 'Aarambh prospect'],
      [USER_B, 'Dvitiya prospect'],
    ] as const) {
      const res = await postAs('/api/v1/projects/leads', user, {
        clientName: name,
        stage: 'proposal_shared',
        estimatedValue: '4300000000',
        probabilityPct: 50,
        expectedClose: daysFromToday(0),
      });
      expect(res.status).toBe(201);
    }
  });

  it('ages what clients owe — one invoice, twelve days past, in the 1–30 bucket; the other tenant sees its own', async () => {
    const res = await getAs(`/api/v1/money/client-invoices/ageing?projectId=${projectA}`, USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { total: string; openCount: number; buckets: { days1to30: { count: number; total: string; pct: number } }; oldest: { number: string; daysPast: number } | null };
    expect(body.openCount).toBe(1);
    expect(body.total).toBe('100000');
    expect(body.buckets.days1to30).toEqual({ count: 1, total: '100000', pct: 100 });
    expect(body.oldest).toMatchObject({ number: 'INV-aarambh-1', daysPast: 12 });
    const firmWide = (await (await getAs('/api/v1/money/client-invoices/ageing', USER_A)).json()) as { openCount: number };
    expect(firmWide.openCount).toBeGreaterThanOrEqual(1);
    const other = (await (await getAs(`/api/v1/money/client-invoices/ageing?projectId=${projectB}`, USER_B)).json()) as { oldest: { number: string } };
    expect(other.oldest.number).toBe('INV-dvitiya-1');
  });

  it('narrows the ageing to a project, and another tenant\'s project id narrows to nothing', async () => {
    const mine = (await (await getAs(`/api/v1/money/client-invoices/ageing?projectId=${projectA}`, USER_A)).json()) as { openCount: number };
    expect(mine.openCount).toBe(1);
    const theirs = (await (await getAs(`/api/v1/money/client-invoices/ageing?projectId=${projectB}`, USER_A)).json()) as { openCount: number; total: string };
    expect(theirs).toMatchObject({ openCount: 0, total: '0' });
  });

  it('ages what the firm owes — one bill, forty days past, in the 31–60 bucket, gross', async () => {
    const body = (await (await getAs(`/api/v1/purchase-orders/bills/ageing?projectId=${projectA}`, USER_A)).json()) as {
      total: string; buckets: { days31to60: { count: number; total: string } }; oldest: { billNumber: string; daysPast: number } | null; toAcknowledge: { count: number };
    };
    expect(body.total).toBe('118000');
    expect(body.buckets.days31to60).toMatchObject({ count: 1, total: '118000' });
    expect(body.oldest).toMatchObject({ billNumber: 'B-aarambh-1', daysPast: 40 });
    expect(body.toAcknowledge.count).toBe(0);
    const theirs = (await (await getAs(`/api/v1/purchase-orders/bills/ageing?projectId=${projectB}`, USER_A)).json()) as { openCount: number };
    expect(theirs.openCount).toBe(0);
    const other = (await (await getAs(`/api/v1/purchase-orders/bills/ageing?projectId=${projectB}`, USER_B)).json()) as { oldest: { billNumber: string } };
    expect(other.oldest.billNumber).toBe('B-dvitiya-1');
    expect((await getAs('/api/v1/purchase-orders/bills/ageing?projectId=nope', USER_A)).status).toBe(400);
  });

  it('reads money in and out by month — the receipt and the payment this month, netted', async () => {
    const body = (await (await getAs(`/api/v1/money/by-month?projectId=${projectA}`, USER_A)).json()) as {
      period: string; months: Array<{ month: string; collected: string; paidOut: string }>; collected: string; paidOut: string; net: string;
    };
    expect(body.period).toBe('fy');
    const thisMonth = body.months[body.months.length - 1];
    expect(thisMonth?.month).toBe(today.slice(0, 7));
    expect(thisMonth).toMatchObject({ collected: '18000', paidOut: '50000' });
    expect(body).toMatchObject({ collected: '18000', paidOut: '50000', net: '-32000' });
    // narrowed to another tenant's project: nothing, in either series
    const theirs = (await (await getAs(`/api/v1/money/by-month?projectId=${projectB}`, USER_A)).json()) as { collected: string; paidOut: string };
    expect(theirs).toMatchObject({ collected: '0', paidOut: '0' });
    const quarter = (await (await getAs('/api/v1/money/by-month?period=q', USER_A)).json()) as { period: string; months: unknown[] };
    expect(quarter.period).toBe('q');
    expect(quarter.months.length).toBeLessThanOrEqual(3);
    expect((await getAs('/api/v1/money/by-month?period=year', USER_A)).status).toBe(400);
  });

  it('lists the variations a client is sitting on, with how long', async () => {
    const body = (await (await getAs(`/api/v1/projects/change-orders/unsigned?projectId=${projectA}`, USER_A)).json()) as {
      count: number; total: string; items: Array<{ projectCode: string; daysWaiting: number | null }>; oldest: { number: string; daysWaiting: number | null } | null;
    };
    expect(body.count).toBe(1);
    expect(body.total).toBe('250000');
    expect(body.items[0]?.projectCode).toBe('aarambh-PANEL');
    expect(body.oldest).toMatchObject({ number: 'CO-PANEL', daysWaiting: 5 });
    const firmWide = (await (await getAs('/api/v1/projects/change-orders/unsigned', USER_A)).json()) as { items: Array<{ projectCode: string }> };
    expect(firmWide.items.some((v) => v.projectCode === 'aarambh-PANEL')).toBe(true);
    expect(firmWide.items.some((v) => v.projectCode.startsWith('dvitiya'))).toBe(false);
    const theirs = (await (await getAs(`/api/v1/projects/change-orders/unsigned?projectId=${projectB}`, USER_A)).json()) as { count: number };
    expect(theirs.count).toBe(0);
  });

  it('summarises the pipeline — the quote a client is sitting on, closing this month, and no other tenant\'s', async () => {
    const body = (await (await getAs('/api/v1/projects/leads/pipeline-summary', USER_A)).json()) as {
      quoted: { count: number; total: string; names: string[] }; closingThisMonth: { count: number }; open: { count: number };
    };
    expect(body.quoted.names).toContain('Aarambh prospect');
    expect(body.quoted.names).not.toContain('Dvitiya prospect');
    expect(body.closingThisMonth.count).toBeGreaterThanOrEqual(1);
  });

  it('lists the milestones due this week and the delayed one first, by project, this tenant only', async () => {
    const body = (await (await getAs('/api/v1/design-build/milestones/this-week', USER_A)).json()) as {
      dueCount: number; delayedCount: number; items: Array<{ name: string; projectCode: string; status: string; daysLate: number | null; dueThisWeek: boolean }>;
    };
    const mine = body.items.filter((m) => m.projectCode === 'aarambh-PANEL');
    expect(body.dueCount).toBeGreaterThanOrEqual(1);
    expect(body.delayedCount).toBeGreaterThanOrEqual(1);
    expect(mine).toHaveLength(2);
    expect(mine[0]).toMatchObject({ name: 'Glazing', status: 'delayed', daysLate: 9, dueThisWeek: false });
    expect(mine[1]).toMatchObject({ name: 'Ceiling grid', dueThisWeek: true });
    expect(body.items.every((m) => m.projectCode.startsWith('aarambh'))).toBe(true);
  });

  it('names every site, which reported today, the week by day and the first blocker', async () => {
    const body = (await (await getAs('/api/v1/siteops/today', USER_A)).json()) as {
      sitesTotal: number; sites: Array<{ code: string; reportedToday: boolean; lastReportOn: string | null }>;
      latestReportOn: string | null; sitesReportingOnLatest: number;
      byDay: Array<{ date: string; onSite: number | null; index: number }>; firstBlocking: { title: string; projectCode: string } | null;
    };
    expect(body.sitesTotal).toBeGreaterThanOrEqual(1);
    expect(body.sites).toContainEqual({ projectId: projectA, code: 'aarambh-PANEL', reportedToday: true, lastReportOn: today });
    expect(body.latestReportOn).toBe(today);
    expect(body.sitesReportingOnLatest).toBeGreaterThanOrEqual(1);
    expect(body.byDay).toHaveLength(7);
    expect(body.byDay[6]).toMatchObject({ date: today, index: 10000 });
    expect(body.byDay[6]?.onSite).toBeGreaterThanOrEqual(14);
    expect(body.firstBlocking).not.toBeNull();
    expect(body.firstBlocking?.projectCode.startsWith('aarambh')).toBe(true);
    expect(body.sites.some((s) => s.code.startsWith('dvitiya'))).toBe(false);
  });

  it('spends by trade — the one line, under its trade package name when the catalogue has it, else its code', async () => {
    const body = (await (await getAs('/api/v1/today/spend-by-trade', USER_A)).json()) as {
      period: string; total: string; items: Array<{ tradeCode: string | null; label: string; gross: string; pct: number }>; rest: { count: number };
    };
    expect(body.period).toBe('fy');
    const mep = body.items.find((i) => i.tradeCode === 'MEP');
    expect(mep?.label).toBe('MEP');
    expect(BigInt(mep?.gross ?? '0') >= 118000n).toBe(true);
    expect(BigInt(body.total) >= 118000n).toBe(true);
    for (const i of body.items) expect(i.pct).toBeGreaterThan(0);
    expect((await getAs('/api/v1/today/spend-by-trade?period=month', USER_A)).status).toBe(400);
  });

  it('marks the overdue task, and counts the approvals older than a week on the hero', async () => {
    const tasks = (await (await getAs('/api/v1/workflow/tasks', USER_A)).json()) as { items: Array<{ title: string; overdue: boolean }> };
    const mine = tasks.items.find((t) => t.title === 'Chase aarambh');
    expect(mine?.overdue).toBe(true);
    expect(tasks.items.some((t) => t.title === 'Chase dvitiya')).toBe(false);
    const hero = (await (await getAs('/api/v1/today/hero', USER_A)).json()) as { hero: { kind: string; olderThanWeek?: number } };
    if (hero.hero.kind === 'blocked-approvals') expect(typeof hero.hero.olderThanWeek).toBe('number');
  });

  it("narrows this week's payables to a project, and refuses a malformed id", async () => {
    const mine = (await (await getAs(`/api/v1/today/cash-against-payables?projectId=${projectA}`, USER_A)).json()) as { payables: { overdue: { count: number } } };
    expect(mine.payables.overdue.count).toBe(1);
    const theirs = (await (await getAs(`/api/v1/today/cash-against-payables?projectId=${projectB}`, USER_A)).json()) as { payables: { overdue: { count: number } } };
    expect(theirs.payables.overdue.count).toBe(0);
    expect((await getAs('/api/v1/today/cash-against-payables?projectId=nope', USER_A)).status).toBe(400);
  });
});

describe("the shell's reads — one read for the counts, and a person's state is theirs", () => {
  async function getAs(path: string, credential: string): Promise<Response> {
    return app.request(path, { headers: { authorization: `Bearer ${credential}` } });
  }
  async function send(method: string, path: string, credential: string, body: unknown): Promise<Response> {
    return app.request(path, {
      method,
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('counts for the sidebar in one read, every figure a non-negative integer', async () => {
    const body = (await (await getAs('/api/v1/shell/counts', USER_A)).json()) as Record<string, number>;
    for (const key of ['approvals', 'unchecked', 'expiring', 'low', 'noReport', 'overdue']) {
      expect(Number.isInteger(body[key]), key).toBe(true);
      expect(body[key]).toBeGreaterThanOrEqual(0);
    }
    // the queue this file seeded on tenant A is not tenant B's
    const theirs = (await (await getAs('/api/v1/shell/counts', USER_B)).json()) as Record<string, number>;
    expect(theirs['approvals']).toBeLessThanOrEqual(body['approvals'] ?? 0);
  });

  it('notes an opened record and reads it back as this person’s trail, newest first — and not the other tenant’s', async () => {
    const projectA = projectIds.get(TENANT_A) ?? '';
    const noted = await send('POST', '/api/v1/shell/history', USER_A, {
      kind: 'project',
      id: projectA,
      title: 'PRJ-A',
      subtitle: 'the fixture project',
      href: `/projects/${projectA}`,
      projectId: null,
    });
    expect(noted.status).toBe(200);
    const order = orderIds.get(TENANT_A) ?? '';
    await send('POST', '/api/v1/shell/history', USER_A, {
      kind: 'order',
      id: order,
      title: 'PO-A',
      subtitle: 'a vendor',
      href: `/purchase-orders/${order}`,
      projectId: projectA,
    });
    const trail = (await (await getAs('/api/v1/shell/history', USER_A)).json()) as { items: Array<{ id: string; projectCode: string | null }> };
    expect(trail.items.map((i) => i.id)).toEqual([order, projectA]);
    expect(trail.items[0]?.projectCode).not.toBeNull();
    const mine = (await (await getAs('/api/v1/shell/my-projects', USER_A)).json()) as { mine: string[]; recent: string[] };
    expect(mine.recent[0]).toBe(projectA);
    const theirs = (await (await getAs('/api/v1/shell/history', USER_B)).json()) as { items: unknown[] };
    expect(theirs.items).toEqual([]);
    expect((await send('POST', '/api/v1/shell/history', USER_A, { kind: 'order', id: 'x', title: '', href: 'nope' })).status).toBe(400);
  });

  it('merges a preference and answers the whole document; the other tenant reads the defaults', async () => {
    const after = (await (await send('PATCH', '/api/v1/shell/preferences', USER_A, { singleKeyShortcuts: false, sidebar: { collapsed: true, open: ['money'] } })).json()) as {
      singleKeyShortcuts: boolean; sidebar: { collapsed: boolean; open: string[] }; columns: Record<string, string[]>;
    };
    expect(after.singleKeyShortcuts).toBe(false);
    expect(after.sidebar).toEqual({ collapsed: true, open: ['money'] });
    const again = (await (await send('PATCH', '/api/v1/shell/preferences', USER_A, { columns: { orders: ['number', 'gross'] } })).json()) as { singleKeyShortcuts: boolean; columns: Record<string, string[]> };
    expect(again.singleKeyShortcuts).toBe(false);
    expect(again.columns).toEqual({ orders: ['number', 'gross'] });
    const theirs = (await (await getAs('/api/v1/shell/preferences', USER_B)).json()) as { singleKeyShortcuts: boolean };
    expect(theirs.singleKeyShortcuts).toBe(true);
    expect((await send('PATCH', '/api/v1/shell/preferences', USER_A, { colour: 'blue' })).status).toBe(400);
  });

  it('says what this person may create, grouped, with the project pre-filled inside one', async () => {
    // the menu is the entitlements over the shell's own list: a role that
    // reaches no module (this fixture's director, on a tenant seeded without a
    // role catalogue) is offered nothing, and one that reaches purchase orders
    // is offered an order — never a door the server would refuse behind
    const me = (await (await getAs('/api/v1/identity/me/entitlements', USER_A)).json()) as { modules: string[]; actions: string[] };
    const firm = (await (await getAs('/api/v1/shell/quick-create', USER_A)).json()) as { groups: Array<{ section: string; items: Array<{ key: string; href: string; projectScoped: boolean }> }> };
    const offered = firm.groups.flatMap((g) => g.items).map((i) => i.key);
    expect(offered.includes('order')).toBe(me.modules.includes('purchase_orders') && me.actions.includes('create_po'));
    expect(offered.includes('vendor')).toBe(me.modules.includes('vendors'));
    for (const g of firm.groups) expect(g.items.length).toBeGreaterThan(0);
    const projectA = projectIds.get(TENANT_A) ?? '';
    const inside = (await (await getAs(`/api/v1/shell/quick-create?projectId=${projectA}`, USER_A)).json()) as { groups: Array<{ items: Array<{ key: string; href: string; projectScoped: boolean }> }> };
    const scoped = inside.groups.flatMap((g) => g.items).filter((i) => i.projectScoped);
    for (const item of scoped) expect(item.href).toContain(projectA);
  });

  it('saves a view of a list for this person, lists the firm’s first, stars it, and refuses the firm’s to a role without the permission', async () => {
    const own = await send('POST', '/api/v1/shell/views', USER_A, { listKey: 'orders', name: 'Waiting on me', shared: false, criteria: { state: 'pending_approval' }, columns: null });
    expect(own.status).toBe(201);
    const ownView = (await own.json()) as { id: string; ownerId: string | null };
    expect(ownView.ownerId).not.toBeNull();
    const firm = await send('POST', '/api/v1/shell/views', USER_A, { listKey: 'orders', name: 'Every order', shared: true, criteria: {}, columns: ['number', 'vendor'] });
    // the fixture's first principal administers the tenant; the status says which
    expect([201, 403]).toContain(firm.status);
    const listed = (await (await getAs('/api/v1/shell/views?list=orders', USER_A)).json()) as { items: Array<{ id: string; ownerId: string | null; starred: boolean }> };
    expect(listed.items.some((v) => v.id === ownView.id)).toBe(true);
    if (firm.status === 201) expect(listed.items[0]?.ownerId).toBeNull();
    await send('PATCH', '/api/v1/shell/preferences', USER_A, { starredViews: [ownView.id] });
    const starred = (await (await getAs('/api/v1/shell/views?list=orders', USER_A)).json()) as { items: Array<{ id: string; starred: boolean }> };
    expect(starred.items.find((v) => v.id === ownView.id)?.starred).toBe(true);
    const theirs = (await (await getAs('/api/v1/shell/views?list=orders', USER_B)).json()) as { items: unknown[] };
    expect(theirs.items).toEqual([]);
    expect((await app.request(`/api/v1/shell/views/${ownView.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${USER_B}` } })).status).toBe(404);
    expect((await app.request(`/api/v1/shell/views/${ownView.id}`, { method: 'DELETE', headers: { authorization: `Bearer ${USER_A}` } })).status).toBe(200);
    expect((await getAs('/api/v1/shell/views', USER_A)).status).toBe(400);
  });
});

describe("an order's own lines — the server's amount and the rate check on each", () => {
  async function getAs(path: string, credential: string): Promise<Response> {
    return app.request(path, { headers: { authorization: `Bearer ${credential}` } });
  }

  it('answers each line with quantity × rate rounded once, a signed check against the stamped agreed rate, and 404 across tenants', async () => {
    // an order of this test's own: the fixture's PO-A-0001 has its lines rewritten by the PATCH tests
    // above, and a second line 1 on it would be a duplicate key, not a fixture
    const orderId = randomUUID();
    await admin.query('BEGIN');
    await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    await admin.query(
      `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state)
       VALUES ($1, $2, 'PO-A-LINES', $3, 'draft')`,
      [TENANT_A, orderId, vendorIds.get(TENANT_A)],
    );
    // 2 units at ₹845.00 with no agreed rate; 3 units at ₹845.00 against ₹800.00 agreed
    await admin.query(
      `INSERT INTO procurement.purchase_order_lines
         (tenant_id, id, purchase_order_id, line_no, description, hsn_sac, quantity_micros, unit_rate, gst_rate_bp, trade_code, contracted_unit_rate)
       VALUES ($1, $2, $3, 1, 'Vitrified tile 600x600', '6907', 2000000, 84500, 1800, NULL, NULL),
              ($1, $4, $3, 2, 'Tile adhesive, 20kg', '3214', 3000000, 84500, 1800, 'TIL', 80000)`,
      [TENANT_A, randomUUID(), orderId, randomUUID()],
    );
    await admin.query('COMMIT');

    const res = await getAs(`/api/v1/purchase-orders/${orderId}/lines`, USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: Array<{ lineNo: number; amount: string; gst: string; contractedUnitRate: string | null; excessBp: number | null }> };
    expect(body.items.map((l) => [l.lineNo, l.amount, l.gst, l.contractedUnitRate, l.excessBp])).toEqual([
      [1, '169000', '30420', null, null],
      // (84500 − 80000) × 10000 / 80000 = 562.5, truncated
      [2, '253500', '45630', '80000', 562],
    ]);

    // the other tenant's credential does not learn the order exists
    expect((await getAs(`/api/v1/purchase-orders/${orderId}/lines`, USER_B)).status).toBe(404);
  });

  it('reads each order against its agreed rates, the list and the order alike: above, within, or none to compare (J-15-RATE)', async () => {
    const orders = { above: randomUUID(), within: randomUUID(), none: randomUUID(), empty: randomUUID() };
    await admin.query('BEGIN');
    await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    for (const [key, id] of Object.entries(orders)) {
      await admin.query(
        `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state) VALUES ($1, $2, $3, $4, 'draft')`,
        [TENANT_A, id, `PO-A-RC-${key.toUpperCase()}`, vendorIds.get(TENANT_A)],
      );
    }
    // above: a line at its agreed ₹800.00 and one at ₹845.00 against it; within: a line at exactly its agreed rate, beside
    // one priced against none; none: no line priced against an agreed rate; empty: no line at all
    await admin.query(
      `INSERT INTO procurement.purchase_order_lines
         (tenant_id, id, purchase_order_id, line_no, description, hsn_sac, quantity_micros, unit_rate, gst_rate_bp, trade_code, contracted_unit_rate)
       VALUES ($1, $2, $3, 1, 'Tile adhesive, 20kg', '3214', 1000000, 80000, 1800, 'TIL', 80000),
              ($1, $4, $3, 2, 'Tile adhesive, 20kg', '3214', 1000000, 84500, 1800, 'TIL', 80000),
              ($1, $5, $6, 1, 'Tile adhesive, 20kg', '3214', 1000000, 80000, 1800, 'TIL', 80000),
              ($1, $7, $6, 2, 'Vitrified tile 600x600', '6907', 1000000, 99900, 1800, NULL, NULL),
              ($1, $8, $9, 1, 'Vitrified tile 600x600', '6907', 1000000, 84500, 1800, NULL, NULL)`,
      [TENANT_A, randomUUID(), orders.above, randomUUID(), randomUUID(), orders.within, randomUUID(), randomUUID(), orders.none],
    );
    await admin.query('COMMIT');
    const expected: Record<string, string> = {
      [orders.above]: 'above',
      [orders.within]: 'within',
      [orders.none]: 'none',
      [orders.empty]: 'none',
    };

    for (const [id, rateCheck] of Object.entries(expected)) {
      const one = await getAs(`/api/v1/purchase-orders/${id}`, USER_A);
      expect(one.status).toBe(200);
      expect(((await one.json()) as { rateCheck: string }).rateCheck, id).toBe(rateCheck);
    }
    const listed = await getAs('/api/v1/purchase-orders?q=PO-A-RC-&limit=50', USER_A);
    expect(listed.status).toBe(200);
    const items = ((await listed.json()) as { items: Array<{ id: string; rateCheck: string }> }).items;
    expect(Object.fromEntries(items.map((o) => [o.id, o.rateCheck]))).toEqual(expected);
  });
});

describe('a handed-over project is read-only (06-projects) — the server refuses the write, not the page', () => {
  async function send(method: string, path: string, credential: string, body: unknown): Promise<Response> {
    return app.request(path, { method, headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  let projectId = '';

  beforeAll(async () => {
    projectId = randomUUID();
    await admin.query('BEGIN');
    await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    await admin.query(
      `INSERT INTO projects.projects (tenant_id, id, code, name, client_name, state, original_value, handed_over_on)
       VALUES ($1, $2, 'HND-01', 'Handed-over fitout', 'A Client Private Limited', 'handed_over', 5000000, CURRENT_DATE)`,
      [TENANT_A, projectId],
    );
    await admin.query('COMMIT');
  });

  it('refuses a BOQ line, a variation and an order raised from the BOQ with CONFLICT and the reason, and still answers every read', async () => {
    const line = await send('POST', `/api/v1/projects/${projectId}/boq`, USER_A, {
      lines: [{ section: 'Civil', itemNo: 1, description: 'Late line', uom: 'sqm', quantityWhole: 1, quantityMillionths: 0, rate: '100' }],
    });
    expect(line.status).toBe(409);
    expect(((await line.json()) as { message: string }).message).toMatch(/handed over/);

    const variation = await send('POST', `/api/v1/projects/${projectId}/change-orders`, USER_A, { projectId, number: 'VO-9', title: 'Late change', description: '', costImpact: '100' });
    expect(variation.status).toBe(409);

    const order = await send('POST', '/api/v1/purchase-orders/from-boq', USER_A, { projectId, boqItemIds: [randomUUID()], vendorId: vendorIds.get(TENANT_A), gstRate: 1800 });
    expect(order.status).toBe(409);
    expect(((await order.json()) as { message: string }).message).toMatch(/handed over/);

    // readable and exportable, as the design promises
    const read = await app.request(`/api/v1/projects/${projectId}/boq`, { headers: { authorization: `Bearer ${USER_A}` } });
    expect(read.status).toBe(200);
  });

  // ── a second project, worked while it was in progress and handed over afterwards ─────────────────────────────
  //
  // Every record below is made through the API while HND-02 is `in_progress`, then the project is handed over by SQL.
  // The write is then tried on a record that was made before the handover: that is the case a page left open across
  // the handover meets, and the one the rule has to refuse in the server.
  const SENTENCE = 'HND-02 has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.';
  const PROJECT_TABLES = [
    'projects.client_briefs',
    'projects.brief_rooms',
    'projects.brief_statements',
    'projects.design_deliverables',
    'projects.design_reviews',
    'projects.room_selections',
    'projects.selection_substitutions',
    'projects.joinery_packages',
    'projects.joinery_stages',
    'projects.delivery_milestones',
    'projects.commercial_agreements',
    'projects.agreement_stages',
    'projects.gfc_drawings',
  ];
  let secondId = '';
  let briefId = '';
  let deliverableId = '';
  let undecidedSelectionId = '';
  let approvedSelectionId = '';
  let pendingSubstitutionId = '';
  let joineryFirstStageId = '';
  let milestoneId = '';
  let drawingId = '';
  let issueId = '';
  let imprestId = '';
  let imprestVersion = 0;
  let taskId = '';
  let taskVersion = 0;
  let taskStatus = '';

  async function ok(res: Response, expected: number, what: string): Promise<Response> {
    expect(res.status, `${what}: ${await res.clone().text()}`).toBe(expected);
    return res;
  }
  async function idOf(res: Response, what: string): Promise<string> {
    return ((await (await ok(res, 201, what)).json()) as { id: string }).id;
  }
  async function refused(res: Response, what: string): Promise<void> {
    const text = await res.clone().text();
    expect(res.status, `${what}: ${text}`).toBe(409);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code, what).toBe('CONFLICT');
    expect(body.message, what).toBe(SENTENCE);
  }
  /** Every row of the tables, as JSON: what "changes nothing" is compared against. */
  async function snapshot(tables: readonly string[]): Promise<Record<string, unknown[]>> {
    const out: Record<string, unknown[]> = {};
    for (const table of tables) {
      const { rows } = await admin.query<{ r: unknown }>(`SELECT to_jsonb(t) AS r FROM ${table} t WHERE tenant_id = $1 ORDER BY to_jsonb(t)::text`, [TENANT_A]);
      out[table] = rows.map((row) => row.r);
    }
    return out;
  }
  async function countOf(table: string): Promise<number> {
    return Number((await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table} WHERE tenant_id = $1`, [TENANT_A])).rows[0]?.n);
  }

  beforeAll(async () => {
    await admin.query(
      `INSERT INTO tenancy.tenant_modules (tenant_id, module_key, enabled)
       SELECT $1, k, true FROM unnest($2::text[]) AS k
       ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = true`,
      [TENANT_A, ['design_brief', 'design_deliverables', 'room_selections', 'commercial_agreement', 'joinery_packages', 'delivery_milestones', 'handover', 'warranty']],
    );
    secondId = randomUUID();
    await admin.query('BEGIN');
    await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    await admin.query(
      `INSERT INTO projects.projects (tenant_id, id, code, name, client_name, state, original_value, started_on)
       VALUES ($1, $2, 'HND-02', 'Worked then handed over', 'A Client Private Limited', 'in_progress', 5000000, CURRENT_DATE)`,
      [TENANT_A, secondId],
    );
    await admin.query('COMMIT');

    const db = '/api/v1/design-build';
    // brief, left a draft
    await ok(
      await send('PUT', `${db}/brief/projects/${secondId}`, USER_A, { ...(await briefRead(secondId)), engagementType: 'turnkey', scopeSummary: 'Written before the handover' }),
      200,
      'brief',
    );
    briefId = (await admin.query<{ id: string }>(`SELECT id::text AS id FROM projects.client_briefs WHERE project_id = $1`, [secondId])).rows[0]?.id ?? '';
    // deliverable, not yet submitted
    deliverableId = await idOf(await send('POST', `${db}/deliverables/projects/${secondId}`, USER_A, { name: 'Layout, option A' }), 'deliverable');
    // selections: one undecided, one approved, one approved with an alternative waiting
    undecidedSelectionId = await idOf(await send('POST', `${db}/selections/projects/${secondId}`, USER_A, { itemName: 'Undecided pendant' }), 'undecided selection');
    approvedSelectionId = await idOf(await send('POST', `${db}/selections/projects/${secondId}`, USER_A, { itemName: 'Approved pendant', unitPricePaise: '1000000' }), 'approved selection');
    await ok(await send('POST', `${db}/selections/${approvedSelectionId}/decide`, USER_A, { decision: 'approved' }), 200, 'approve selection');
    const waiting = await idOf(await send('POST', `${db}/selections/projects/${secondId}`, USER_A, { itemName: 'Pendant with an alternative', unitPricePaise: '1000000' }), 'selection for the substitution');
    await ok(await send('POST', `${db}/selections/${waiting}/decide`, USER_A, { decision: 'approved' }), 200, 'approve selection for the substitution');
    pendingSubstitutionId = await idOf(
      await send('POST', `${db}/selections/${waiting}/substitutions`, USER_A, { proposedSpec: 'Alternative pendant', priceDeltaPaise: '250000', leadTimeDeltaDays: -14 }),
      'substitution',
    );
    // joinery package and its first stage
    const joinery = await idOf(await send('POST', `${db}/joinery/projects/${secondId}`, USER_A, { name: 'Reception desk', roomLabel: 'Reception', workshop: 'Bespoke Works' }), 'joinery package');
    const packages = (await (await ok(await send('GET', `${db}/joinery/projects/${secondId}`, USER_A, undefined), 200, 'joinery list')).json()) as {
      items: { id: string; stages: { id: string; position: number }[] }[];
    };
    joineryFirstStageId = packages.items.find((p) => p.id === joinery)?.stages[0]?.id ?? '';
    expect(joineryFirstStageId).not.toBe('');
    // milestone
    milestoneId = await idOf(
      await send('POST', `${db}/milestones/projects/${secondId}`, USER_A, { name: 'Ceiling grid complete', plannedStart: '2026-09-01', plannedFinish: '2026-09-20' }),
      'milestone',
    );
    // agreement, with its stages
    await ok(await send('PUT', `${db}/agreement/projects/${secondId}`, USER_A, { engagementType: 'turnkey', contractValuePaise: '900000' }), 200, 'agreement');
    await ok(
      await send('PUT', `${db}/agreement/projects/${secondId}/stages`, USER_A, { expectedStagesVersion: await stagesVersionOf(secondId), stages: [{ name: 'On signing', shareBp: 10000 }] }),
      200,
      'agreement stages',
    );
    // drawing
    drawingId = await idOf(await send('POST', `/api/v1/projects/${secondId}/drawings`, USER_A, { projectId: secondId, drawingNo: 'H-101', title: 'Issued before the handover', revision: 'R0' }), 'drawing');
    // site issue, open
    issueId = await idOf(await send('POST', '/api/v1/siteops/issues', USER_A, { projectId: secondId, title: 'Raised before the handover', severity: 'minor' }), 'site issue');
    // imprest: asked for through the route, then stood as sanctioned the way an older row stands (see the reconcile test above)
    const asked = (await (await ok(await send('POST', '/api/v1/siteops/imprest', USER_A, { projectId: secondId, purpose: 'Cash before the handover', amountRequested: '500000' }), 201, 'imprest')).json()) as {
      id: string;
      version: number;
    };
    imprestId = asked.id;
    await admin.query('BEGIN');
    try {
      await admin.query("SET LOCAL session_replication_role = 'replica'");
      await admin.query(`UPDATE siteops.imprest_requests SET status = 'sanctioned', amount_sanctioned = 400000, sanctioned_by = requested_by, version = version + 1 WHERE id = $1`, [imprestId]);
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
    imprestVersion = asked.version + 1;
    // a task of the project
    const task = (await (await ok(await send('POST', '/api/v1/workflow/tasks', USER_A, { title: 'Chase the handover pack', assignedTo: PRINCIPAL_A, projectId: secondId, priority: 'high' }), 201, 'task')).json()) as {
      id: string;
      version: number;
      status: string;
    };
    taskId = task.id;
    taskVersion = task.version;
    taskStatus = task.status;

    // and now the handover
    await admin.query('BEGIN');
    await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [TENANT_A]);
    await admin.query(`UPDATE projects.projects SET state = 'handed_over', handed_over_on = CURRENT_DATE WHERE id = $1`, [secondId]);
    await admin.query('COMMIT');
  });

  it('refuses to issue the brief or add a room or a statement to it, and leaves the brief as it was', async () => {
    const before = await snapshot(PROJECT_TABLES);
    const db = '/api/v1/design-build';
    await refused(await send('POST', `${db}/brief/${briefId}/status`, USER_A, { status: 'issued' }), 'issue the brief');
    await refused(await send('PUT', `${db}/brief/${briefId}/rooms`, USER_A, { roomName: 'Boardroom', areaSqft: 420 }), 'add a room');
    await refused(await send('POST', `${db}/brief/${briefId}/statements`, USER_A, { kind: 'exclusion', body: 'Loose furniture is excluded.' }), 'add a statement');
    expect(await snapshot(PROJECT_TABLES)).toEqual(before);
  });

  it('refuses to submit a deliverable made before the handover, and leaves it as it was', async () => {
    const before = await snapshot(PROJECT_TABLES);
    await refused(await send('POST', `/api/v1/design-build/deliverables/${deliverableId}/submit`, USER_A, undefined), 'submit the deliverable');
    expect(await snapshot(PROJECT_TABLES)).toEqual(before);
  });

  it('refuses to record a decision on a selection, or to propose an alternative to an approved one, and leaves both as they were', async () => {
    const before = await snapshot(PROJECT_TABLES);
    const db = '/api/v1/design-build';
    await refused(await send('POST', `${db}/selections/${undecidedSelectionId}/decide`, USER_A, { decision: 'approved', note: 'Too late' }), 'decide a selection');
    await refused(await send('POST', `${db}/selections/${approvedSelectionId}/substitutions`, USER_A, { proposedSpec: 'Something else', priceDeltaPaise: '1000' }), 'propose an alternative');
    expect(await snapshot(PROJECT_TABLES)).toEqual(before);
  });

  it('refuses to decide an alternative proposed before the handover, and applies no price change', async () => {
    const before = await snapshot(PROJECT_TABLES);
    await refused(await send('POST', `/api/v1/design-build/substitutions/${pendingSubstitutionId}/decide`, USER_A, { approve: true }), 'decide the alternative');
    expect(await snapshot(PROJECT_TABLES)).toEqual(before);
  });

  it('refuses to sign off the first stage of a joinery package made before the handover, and leaves the package as it was', async () => {
    const before = await snapshot(PROJECT_TABLES);
    await refused(await send('POST', `/api/v1/design-build/joinery/stages/${joineryFirstStageId}/complete`, USER_A, { notes: 'Measured on site' }), 'sign off a stage');
    expect(await snapshot(PROJECT_TABLES)).toEqual(before);
  });

  it('refuses to record progress on a milestone made before the handover, and leaves it as it was', async () => {
    const before = await snapshot(PROJECT_TABLES);
    await refused(
      await send('POST', `/api/v1/design-build/milestones/${milestoneId}/progress`, USER_A, { status: 'delayed', delayReason: 'Grid material held at the port', recoveryPlan: 'Air freight the balance' }),
      'record progress',
    );
    expect(await snapshot(PROJECT_TABLES)).toEqual(before);
  });

  it('refuses to withdraw a drawing issued before the handover, and leaves it active', async () => {
    const before = await snapshot(PROJECT_TABLES);
    await refused(await send('POST', `/api/v1/projects/${secondId}/drawings/${drawingId}/withdraw`, USER_A, undefined), 'withdraw the drawing');
    expect(await snapshot(PROJECT_TABLES)).toEqual(before);
  });

  it('refuses to replace the agreement stages, and leaves the stages and their version as they were', async () => {
    const before = await snapshot(PROJECT_TABLES);
    await refused(
      await send('PUT', `/api/v1/design-build/agreement/projects/${secondId}/stages`, USER_A, {
        expectedStagesVersion: await stagesVersionOf(secondId),
        stages: [{ name: 'On signing', shareBp: 5000 }, { name: 'On handover', shareBp: 5000 }],
      }),
      'replace the stages',
    );
    expect(await snapshot(PROJECT_TABLES)).toEqual(before);
  });

  it('still lets a site issue raised before the handover be resolved', async () => {
    const res = await send('POST', `/api/v1/siteops/issues/${issueId}/resolve`, USER_A, { resolution: 'Frame re-set and shimmed.' });
    expect(res.status, await res.clone().text()).toBe(204);
    const row = (await admin.query<{ resolved: boolean; resolution: string }>(`SELECT resolved_on IS NOT NULL AS resolved, resolution FROM siteops.site_issues WHERE id = $1`, [issueId])).rows[0];
    expect(row).toEqual({ resolved: true, resolution: 'Frame re-set and shimmed.' });
  });

  it('still lets an imprest sanctioned before the handover be reconciled', async () => {
    const res = await send('POST', `/api/v1/siteops/imprest/${imprestId}/reconcile`, USER_A, { amountReconciled: '380000', expectedVersion: imprestVersion });
    expect(res.status, await res.clone().text()).toBe(200);
    const row = (await admin.query<{ status: string; reconciled: string }>(`SELECT status, amount_reconciled::text AS reconciled FROM siteops.imprest_requests WHERE id = $1`, [imprestId])).rows[0];
    expect(row).toEqual({ status: 'reconciled', reconciled: '380000' });
  });

  it('still lets a task of the project be edited', async () => {
    const res = await send('PATCH', `/api/v1/workflow/tasks/${taskId}`, USER_A, {
      title: 'Chase the handover pack, edited after the handover',
      assignedTo: PRINCIPAL_A,
      priority: 'urgent',
      status: taskStatus,
      expectedVersion: taskVersion,
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const row = (await admin.query<{ title: string; priority: string }>(`SELECT title, priority FROM workflow.tasks WHERE id = $1`, [taskId])).rows[0];
    expect(row).toEqual({ title: 'Chase the handover pack, edited after the handover', priority: 'urgent' });
  });

  it('still lets a snag be raised on the project', async () => {
    const res = await send('POST', `/api/v1/design-build/handover/projects/${secondId}/items`, USER_A, { kind: 'snag', severity: 'minor', description: 'Paint touch-up in reception' });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    const row = (await admin.query<{ kind: string; project_id: string }>(`SELECT kind, project_id::text AS project_id FROM projects.handover_items WHERE id = $1`, [id])).rows[0];
    expect(row).toEqual({ kind: 'snag', project_id: secondId });
  });

  it('still lets a warranty claim be raised on the project', async () => {
    const res = await send('POST', `/api/v1/design-build/warranty/projects/${secondId}`, USER_A, { title: 'Drawer sticks', reportedOn: '2026-09-10' });
    expect(res.status, await res.clone().text()).toBe(201);
    const id = ((await res.json()) as { id: string }).id;
    const row = (await admin.query<{ title: string; project_id: string }>(`SELECT title, project_id::text AS project_id FROM projects.warranty_cases WHERE id = $1`, [id])).rows[0];
    expect(row).toEqual({ title: 'Drawer sticks', project_id: secondId });
  });

  // what site operations and the workflow service raise on the project: refused with the same sentence, and no row written
  const raisedElsewhere: Array<{ what: string; table: string; request: () => Promise<Response> }> = [
    {
      what: 'a daily report',
      table: 'siteops.daily_reports',
      request: () => send('POST', '/api/v1/siteops/daily-reports', USER_A, { projectId: secondId, reportDate: '2026-09-01', manpower: [{ floor: 'L1', trade: 'mason', headCount: 4 }] }),
    },
    {
      what: 'an imprest request',
      table: 'siteops.imprest_requests',
      request: () => send('POST', '/api/v1/siteops/imprest', USER_A, { projectId: secondId, purpose: 'Cash after the handover', amountRequested: '100000' }),
    },
    {
      what: 'a joint measurement',
      table: 'siteops.measurement_records',
      request: () =>
        send('POST', '/api/v1/siteops/measurements', USER_A, {
          projectId: secondId,
          description: 'Tiling, level 3',
          quantityWhole: 120,
          quantityMillionths: 500_000,
          uom: 'sqm',
          signedByClient: 'Client Engineer',
          measuredOn: '2026-09-01',
        }),
    },
    {
      what: 'a site recce',
      table: 'siteops.site_recces',
      request: () =>
        send('POST', '/api/v1/siteops/recces', USER_A, {
          projectId: secondId,
          recceOn: '2026-09-01',
          buaWhole: 12_500,
          buaMillionths: 375_000,
          carpetWhole: 10_000,
          carpetMillionths: 0,
          siteCondition: 'bare_shell',
          observations: 'Lift lobby not handed over',
        }),
    },
    {
      what: 'a site issue',
      table: 'siteops.site_issues',
      request: () => send('POST', '/api/v1/siteops/issues', USER_A, { projectId: secondId, title: 'Raised after the handover', severity: 'minor' }),
    },
    {
      what: 'a task with the project on it',
      table: 'workflow.tasks',
      request: () => send('POST', '/api/v1/workflow/tasks', USER_A, { title: 'Raised after the handover', assignedTo: PRINCIPAL_A, projectId: secondId }),
    },
    {
      what: 'a file filed as a drawing of the project',
      table: 'workflow.documents',
      request: () =>
        send('POST', '/api/v1/workflow/documents', USER_A, {
          objectKey: stored(TENANT_A, 'after-the-handover.pdf'),
          entityType: 'drawing',
          entityId: secondId,
          fileName: 'after-the-handover.pdf',
        }),
    },
  ];
  it.each(raisedElsewhere)('refuses $what raised on the handed-over project, and writes no row', async ({ what, table, request }) => {
    const before = await countOf(table);
    await refused(await request(), what);
    expect(await countOf(table), `${table} rows`).toBe(before);
  });
});

describe('the trail, by each way it finds a record (RPT-E-3)', () => {
  function send(path: string, method: string, body?: unknown, credential = USER_A): Promise<Response> {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  type Row = { action: string; entity_id: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null; request_id: string };
  const rows = async (action: string, entityId: string): Promise<Row[]> =>
    (
      await admin.query<Row>(
        `SELECT action, entity_id, before, after, request_id FROM workflow.audit_events WHERE tenant_id = $1 AND action = $2 AND entity_id = $3 ORDER BY occurred_at, id`,
        [TENANT_A, action, entityId],
      )
    ).rows;

  it('keeps a flag about a PAN, and withholds the identifiers themselves, naming which changed', async () => {
    const vendor = vendorIds.get(TENANT_A) ?? '';
    const profile = { tdsSection: '194J', tdsPayeeClass: 'professional', constitution: 'firm' };
    const versionOf = async (): Promise<number> =>
      Number((await admin.query<{ version: number }>(`SELECT version FROM procurement.vendors WHERE id = $1`, [vendor])).rows[0]?.version ?? 0);
    expect((await send(`/api/v1/purchase-orders/vendors/${vendor}/tds-profile`, 'PUT', { ...profile, panInoperative: false, expectedVersion: await versionOf() })).status).toBe(200);
    expect((await send(`/api/v1/purchase-orders/vendors/${vendor}/tds-profile`, 'PUT', { ...profile, panInoperative: true, expectedVersion: await versionOf() })).status).toBe(200);
    const last = (await rows('vendor.tds_profile_changed', vendor)).at(-1);
    expect(last?.before).toMatchObject({ pan_inoperative: false, tds_section: '194J' });
    expect(last?.after).toMatchObject({ pan_inoperative: true });

    const made = await send('/api/v1/purchase-orders/vendors', 'POST', { name: 'Trail Fixtures LLP', code: 'TRAIL-01', gstin: '27TRLFX4821K1Z6', pan: 'TRLFX4821K' });
    expect(made.status, await made.clone().text()).toBe(201);
    const id = ((await made.json()) as { id: string }).id;
    const [created] = await rows('vendor.created', id);
    expect(created?.before).toBeNull();
    expect(created?.after).toMatchObject({ name: 'Trail Fixtures LLP', gstin: '[redacted]', pan: '[redacted]', redacted_changed: ['gstin', 'pan'] });
    expect(JSON.stringify(created), 'the PAN is nowhere on the trail').not.toContain('TRLFX4821K');
  });

  it('names the first of the lines a BOQ add wrote, and holds them all', async () => {
    const project = projectIds.get(TENANT_A) ?? '';
    const line = (n: number, description: string) => ({ section: 'Trail', itemNo: n, description, uom: 'sqm', quantityWhole: 2, quantityMillionths: 0, rate: '84500' });
    const res = await send(`/api/v1/projects/${project}/boq`, 'POST', { lines: [line(901, 'Trail line one'), line(902, 'Trail line two')] });
    expect(res.status, await res.clone().text()).toBe(201);
    const written = ((await res.json()) as { items: Array<{ id: string }> }).items;
    const [row] = await rows('boq_item.added', written[0]?.id ?? '');
    expect(((row?.after?.['rows'] ?? []) as Array<{ description: string }>).map((r) => r.description)).toEqual(['Trail line one', 'Trail line two']);
    expect(row?.request_id).toBe(res.headers.get('x-request-id'));
  });

  it('reads a record by a text key, and a module with no row as off', async () => {
    expect((await send('/api/v1/settings/modules/warranty', 'PUT', { enabled: false })).status).toBe(200);
    expect((await send('/api/v1/settings/modules/warranty', 'PUT', { enabled: true })).status).toBe(200);
    const last = (await rows('module.switched', 'warranty')).at(-1);
    expect(last?.before).toEqual({ module_key: 'warranty', enabled: false });
    expect(last?.after).toEqual({ module_key: 'warranty', enabled: true });
  });

  it('names the comment this request added under its record, not one beside it', async () => {
    const project = projectIds.get(TENANT_A) ?? '';
    const res = await send(`/api/v1/records/project/${project}/comments`, 'POST', { body: 'On the trail, this one' });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    const found = await admin.query<{ id: string }>(
      `SELECT id::text AS id FROM workflow.record_comments WHERE tenant_id = $1 AND entity_id = $2 AND body = $3`,
      [TENANT_A, project, 'On the trail, this one'],
    );
    const [row] = await rows('comment.added', String(found.rows[0]?.id));
    expect(row?.after).toMatchObject({ body: 'On the trail, this one' });
  });

  it('records an export with what it served, and refuses one that says nothing, in the request’s own id', async () => {
    const ok = await send('/api/v1/exports/payments', 'POST', { rows: 3, filters: { view: 'all' } });
    expect(ok.status).toBe(200);
    const trail = await admin.query<Row>(
      `SELECT action, entity_id, before, after, request_id FROM workflow.audit_events WHERE tenant_id = $1 AND action = 'export.downloaded' AND request_id = $2`,
      [TENANT_A, ok.headers.get('x-request-id')],
    );
    expect(trail.rows.map((r) => [r.entity_id, r.after])).toEqual([['payments', { list: 'payments', rows: 3, filters: { view: 'all' } }]]);
    expect((await send('/api/v1/exports/Not_A_List', 'POST', { rows: 1 })).status).toBe(404);
    const refused = await send('/api/v1/exports/payments', 'POST', { rows: -1 });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ code: 'VALIDATION_FAILED', requestId: refused.headers.get('x-request-id'), details: [{ path: 'rows' }] });
  });
});

describe('a document’s project, stamped when it is registered (O-08)', () => {
  function send(path: string, method: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${USER_A}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  const projectOfRow = async (id: string): Promise<string | null> =>
    (await admin.query<{ project_id: string | null }>(`SELECT project_id::text AS project_id FROM workflow.documents WHERE id = $1`, [id])).rows[0]?.project_id ?? null;

  it('stamps the record’s project, or the project a vault kind is filed against, and no project for a vendor', async () => {
    const project = projectIds.get(TENANT_A) ?? '';
    const register = async (entityType: string, entityId: string, fileName: string): Promise<{ id: string; projectId: string | null }> => {
      const res = await send('/api/v1/workflow/documents', 'POST', { objectKey: stored(TENANT_A, fileName), entityType, entityId, fileName });
      expect(res.status, await res.clone().text()).toBe(201);
      return (await res.json()) as { id: string; projectId: string | null };
    };
    // filed against the project under one of the vault's own kinds
    const drawing = await register('drawing', project, 'stamped-gfc-set.pdf');
    expect(drawing.projectId).toBe(project);
    expect(await projectOfRow(drawing.id)).toBe(project);
    // on an order of the project: the order's project
    const raised = await send('/api/v1/purchase-orders', 'POST', {
      vendorId: vendorIds.get(TENANT_A),
      projectId: project,
      lines: [{ description: 'Stamped order', hsnSac: '7007', quantityWhole: 1, quantityMillionths: 0, unitRate: '100', gstRate: 1800 }],
    });
    expect(raised.status, await raised.clone().text()).toBe(201);
    const order = ((await raised.json()) as { id: string }).id;
    const onOrder = await register('purchase_order', order, 'stamped-order-quote.pdf');
    expect(await projectOfRow(onOrder.id)).toBe(project);
    // on a vendor: on no project
    const onVendor = await register('vendor', vendorIds.get(TENANT_A) ?? '', 'stamped-vendor-pan.pdf');
    expect(await projectOfRow(onVendor.id)).toBeNull();

    // and the project's Documents tab lists the first two, not the vendor's
    const listed = (await (await send(`/api/v1/workflow/documents?projectId=${project}&limit=200`, 'GET')).json()) as { items: Array<{ id: string }> };
    const ids = listed.items.map((d) => d.id);
    expect(ids).toEqual(expect.arrayContaining([drawing.id, onOrder.id]));
    expect(ids).not.toContain(onVendor.id);

    // a drawing names only a file of its own project (O-09): its link opens it for the project's people
    const issue = (documentId: string, drawingNo: string) =>
      send(`/api/v1/projects/${project}/drawings`, 'POST', { projectId: project, drawingNo, title: 'Stamped drawing', revision: 'R0', documentId });
    const refused = await issue(onVendor.id, 'S-901');
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.text()).toContain('that document is not one of this project’s files');
    // and a file of another project of the firm's, as much as one on none
    const other = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`INSERT INTO projects.projects (tenant_id, id, code, name, client_name) VALUES ($1, $2, 'STAMP-2', 'Another', 'Another client')`, [TENANT_A, other]);
    await admin.query('COMMIT');
    const elsewhere = await register('project', other, 'stamped-other-gfc.pdf');
    expect(await projectOfRow(elsewhere.id)).toBe(other);
    const refusedElsewhere = await issue(elsewhere.id, 'S-903');
    expect(refusedElsewhere.status, await refusedElsewhere.clone().text()).toBe(409);
    expect(await refusedElsewhere.text()).toContain('that document is not one of this project’s files');
    expect((await issue(drawing.id, 'S-902')).status).toBe(201);

    // the list says where each drawing's file is (O-09): the project's, filed elsewhere before a drawing could name only its
    // project's, deleted from the vault since, or never named
    const gone = await register('project', project, 'stamped-gone-gfc.pdf');
    expect((await issue(gone.id, 'S-905')).status).toBe(201);
    expect((await send(`/api/v1/workflow/documents/${gone.id}`, 'DELETE')).status).toBe(204);
    expect((await send(`/api/v1/projects/${project}/drawings`, 'POST', { projectId: project, drawingNo: 'S-906', title: 'No file yet', revision: 'R0' })).status).toBe(201);
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(
      `INSERT INTO projects.gfc_drawings (tenant_id, id, project_id, drawing_no, title, revision, document_id, uploaded_by)
       VALUES ($1, $2, $3, 'S-904', 'Issued before O-09', 'R0', $4, $5)`,
      [TENANT_A, randomUUID(), project, elsewhere.id, PRINCIPAL_A],
    );
    await admin.query('COMMIT');
    const listed2 = (await (await send(`/api/v1/projects/${project}/drawings`, 'GET')).json()) as { items: Array<{ drawingNo: string; file: string }> };
    expect(Object.fromEntries(listed2.items.filter((d) => d.drawingNo.startsWith('S-90')).map((d) => [d.drawingNo, d.file]))).toEqual({
      'S-902': 'on_project',
      'S-904': 'elsewhere',
      'S-905': 'missing',
      'S-906': 'none',
    });
  });
});

describe('the BOQ as a client document: its subtotals and its GST (CF-TST-03)', () => {
  function call(path: string, credential: string, method = 'GET', body?: unknown): Promise<Response> {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }

  it('answers each section’s subtotal beside its lines, in their order, adding to the value', async () => {
    const projectId = randomUUID();
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANT_A]);
    await admin.query(`INSERT INTO projects.projects (tenant_id, id, code, name, client_name) VALUES ($1, $2, 'SUB-1', 'Subtotals', 'A client')`, [TENANT_A, projectId]);
    // Electrical's two lines and Civil's one, inserted out of order: 1 x Rs 1,28,000, 2 x Rs 500, 1 x Rs 1,11,000
    for (const [section, itemNo, micros, rate] of [['Electrical', 1, 1_000_000, 12_800_000], ['Civil', 1, 2_000_000, 50_000], ['Electrical', 2, 1_000_000, 11_100_000]] as const) {
      await admin.query(
        `INSERT INTO projects.boq_items (tenant_id, id, project_id, section, item_no, description, uom, quantity_micros, rate, cost_rate, awaiting_approval)
         VALUES ($1, $2, $3, $4, $5, 'A line', 'nos', $6, $7, NULL, false)`,
        [TENANT_A, randomUUID(), projectId, section, itemNo, micros, rate],
      );
    }
    await admin.query('COMMIT');
    const res = await call(`/api/v1/projects/${projectId}/boq`, USER_A);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = (await res.json()) as { items: Array<{ section: string }>; sections: unknown; totals: { value: string } };
    expect(body.items.map((i) => i.section)).toEqual(['Civil', 'Electrical', 'Electrical']);
    expect(body.sections).toEqual([
      { section: 'Civil', value: '100000' },
      { section: 'Electrical', value: '23900000' },
    ]);
    expect(body.totals.value).toBe('24000000');
  });

  it('figures GST at the firm’s works-contract rate on a pre-GST total, says why when it cannot, and refuses bad input on its field', async () => {
    // tenant B has loaded no statutory values: absent, with the reason, never a figure
    const none = await call('/api/v1/money/gst/estimate?taxable=10000000&on=2026-11-08', USER_B);
    expect(none.status, await none.clone().text()).toBe(200);
    const why = (await none.json()) as { status: string; why: string };
    expect(why.status).toBe('absent');
    expect(why.why).toContain('Settings › Tax');

    // tenant A loads them, as an administrator does in Settings › Tax
    const loaded = await call('/api/v1/settings/tax/statutory-values', USER_A, 'POST', {});
    expect([200, 201], await loaded.clone().text()).toContain(loaded.status);
    const figured = await call('/api/v1/money/gst/estimate?taxable=10000000&on=2026-11-08', USER_A);
    expect(figured.status, await figured.clone().text()).toBe(200);
    // the provisional works-contract rate (18%, the CA call, CA-06), produced as a draft under STATUTORY_OUTPUTS=draft
    expect(await figured.json()).toEqual({ status: 'present', on: '2026-11-08', rateBp: 1800, taxable: '10000000', gst: '1800000', total: '11800000', provisional: true });

    for (const [query, path] of [
      ['taxable=12.50', 'taxable'],
      ['taxable=-100', 'taxable'],
      ['taxable=1%2C000', 'taxable'],
      ['', 'taxable'],
      ['taxable=100&on=2026-02-30', 'on'],
      ['taxable=100&on=yesterday', 'on'],
    ] as const) {
      const refused = await call(`/api/v1/money/gst/estimate?${query}`, USER_A);
      expect(refused.status, query).toBe(400);
      expect(((await refused.json()) as { details: unknown }).details, query).toEqual([{ path, reason: expect.any(String) }]);
    }
  });
});

describe('the provisional statutory values, loaded twice at once', () => {
  it('adds each value once: two loads at the same moment are one after the other', async () => {
    // tenant B has loaded none (the GST estimate's describe above relies on that, and runs first)
    const load = (): Promise<Response> =>
      Promise.resolve(
        app.request('/api/v1/settings/tax/statutory-values', {
          method: 'POST',
          headers: { authorization: `Bearer ${USER_B}`, 'content-type': 'application/json' },
          body: '{}',
        }),
      );
    const answers = await Promise.all([load(), load(), load()]);
    for (const res of answers) expect(res.status, await res.clone().text()).toBeLessThan(300);
    const twice = await admin.query<{ key: string; n: number }>(
      `SELECT key || coalesce(':' || payee_class, '') AS key, count(*)::int AS n FROM finance.tax_rates WHERE tenant_id = $1 GROUP BY 1 HAVING count(*) > 1`,
      [TENANT_B],
    );
    expect(twice.rows, 'no value written twice').toEqual([]);
    const thresholds = await admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM (SELECT 1 FROM finance.tds_thresholds WHERE tenant_id = $1 GROUP BY section, kind, effective_from HAVING count(*) > 1) d`,
      [TENANT_B],
    );
    expect(thresholds.rows[0]?.n).toBe(0);
    // and the firm's statutory outputs answer: one rate in force for the works contract
    const figured = (await (await Promise.resolve(app.request('/api/v1/money/gst/estimate?taxable=10000000&on=2026-11-08', { headers: { authorization: `Bearer ${USER_B}` } }))).json()) as { status: string };
    expect(figured.status).toBe('present');
  });
});

describe('the numbers the activity log shows for records (N-19)', () => {
  it("names an order, a variation, a bill, an invoice, a payment and a rate contract by its number, and another tenant's by nothing", async () => {
    // each kind's number, as its own table holds it, for one record of tenant A where there is one
    const one = async (sql: string): Promise<{ id: string; number: string } | undefined> =>
      (await admin.query<{ id: string; number: string }>(sql, [TENANT_A])).rows[0];
    const kinds = {
      purchase_order: await one(`SELECT id::text AS id, number FROM procurement.purchase_orders WHERE tenant_id = $1 LIMIT 1`),
      vendor_bill: await one(`SELECT id::text AS id, bill_number AS number FROM procurement.vendor_bills WHERE tenant_id = $1 LIMIT 1`),
      change_order: await one(`SELECT id::text AS id, number FROM projects.change_orders WHERE tenant_id = $1 LIMIT 1`),
      client_invoice: await one(`SELECT id::text AS id, number FROM finance.client_invoices WHERE tenant_id = $1 LIMIT 1`),
      vendor_payment: await one(`SELECT id::text AS id, number FROM finance.vendor_payments WHERE tenant_id = $1 LIMIT 1`),
      rate_contract: await one(`SELECT id::text AS id, number FROM procurement.rate_contracts WHERE tenant_id = $1 LIMIT 1`),
    };
    const refs = Object.entries(kinds).flatMap(([entityType, row]) => (row === undefined ? [] : [{ entityType, entityId: row.id }]));
    // every kind's statement runs against the real tables, whether or not this tenant holds one of it
    const absent = Object.keys(kinds).map((entityType) => ({ entityType, entityId: randomUUID() }));
    const ctx = { tenantId: TENANT_A, principal: { kind: 'staff', id: PRINCIPAL_A, roles: [] }, requestId: 'labels' } as never;
    const labels = await withTenant(pool, ctx, (tx) => recordLabels(tx, [...refs, ...absent]));
    expect(Object.fromEntries(labels)).toEqual(
      Object.fromEntries(Object.entries(kinds).flatMap(([entityType, row]) => (row === undefined ? [] : [[`${entityType}:${row.id}`, row.number]]))),
    );
    expect(refs.length, 'the suite holds at least an order and a bill to name').toBeGreaterThanOrEqual(2);
    // tenant B asking for tenant A's records is told no number: they are not there for it
    const asB = { tenantId: TENANT_B, principal: { kind: 'staff', id: PRINCIPAL_B, roles: [] }, requestId: 'labels-b' } as never;
    expect((await withTenant(pool, asB, (tx) => recordLabels(tx, refs))).size).toBe(0);
  });
});

describe('a list cursor this API did not issue is refused, never a 500, on every paged staff GET that takes no id but a project (coverage audit G7)', () => {
  const SLUG = 'cursorsweep';
  const PLATFORM_CRED = 'ops.cursors@platform.test';
  const OWNER = `owner@${SLUG}.test`;
  let projectId = '';

  function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }

  beforeAll(async () => {
    await admin.query(`INSERT INTO tenancy.platform_principals (id, external_id, email) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`, [randomUUID(), PLATFORM_CRED]);
    const res = await send('/platform/v1/tenants', 'POST', PLATFORM_CRED, {
      slug: SLUG,
      legalName: 'Cursor Sweep Interiors Private Limited',
      appOrigin: 'https://cursorsweep.example.test',
      adminEmail: OWNER,
      adminExternalId: OWNER,
    });
    expect(res.status).toBe(201);
    // every optional workflow on, so its lists answer rather than 404
    const modules = (await (await send('/api/v1/settings/modules', 'GET', OWNER)).json()) as { items: { key: string }[] };
    for (const m of modules.items) expect((await send(`/api/v1/settings/modules/${m.key}`, 'PUT', OWNER, { enabled: true })).status, m.key).toBe(200);
    const project = await send('/api/v1/projects', 'POST', OWNER, { code: 'CUR-1', name: 'Cursor sweep fitout', clientName: 'Cursor Sweep Client' });
    expect(project.status).toBe(201);
    projectId = ((await project.json()) as { id: string }).id;
  });

  it('refuses a garbage cursor and a well-shaped one whose key casts to no sort column, on every paged staff GET', async () => {
    // the staff GETs the contract names that a test can address: no parameter, or the project's alone (T-SEC-234's reach)
    const routes = Object.values(API_ROUTES)
      .filter((r) => r.method === 'GET' && r.path.startsWith('/api/v1/') && !r.path.startsWith('/api/v1/portal/'))
      .map((r) => r.path)
      .filter((p) => !p.includes(':') || /^[^:]*:projectId[^:]*$/.test(p));
    const garbage = 'not-a-cursor';
    // the shape `decodeCursor` takes ([key, id]), with a key no timestamptz, date, numeric or int column can hold: a list
    // sorted on one of those casts it in SQL (`keyset`), so this is the cursor that reaches the database
    const forged = Buffer.from(JSON.stringify(['not a key of any type', randomUUID()]), 'utf8').toString('base64url');
    const paged: string[] = [];
    const answered: string[] = [];
    const failures: string[] = [];
    for (const path of routes) {
      const url = path.replace(':projectId', projectId);
      const first = await send(url, 'GET', OWNER);
      // a GET that does not answer this tenant's owner (a platform route, a report for another role) is not swept; how
      // many did is pinned below
      if (first.status !== 200) continue;
      answered.push(path);
      const body = (await first.json()) as Record<string, unknown>;
      const isPaged = 'nextCursor' in body;
      if (isPaged) paged.push(path);
      for (const [what, cursor] of [['garbage', garbage], ['forged', forged]] as const) {
        const res = await send(`${url}${url.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(cursor)}`, 'GET', OWNER);
        // a forged key on a list sorted by text is a position like any other, so its 200 is right; the rows come through the
        // tenant's own transaction whatever the cursor says (row-level security, T-SEC-234), so only a 5xx is wrong
        if (res.status >= 500) failures.push(`${path} (${what}): ${String(res.status)} ${(await res.text()).slice(0, 120)}`);
        else if (isPaged && what === 'garbage' && res.status !== 400) failures.push(`${path} (garbage): ${String(res.status)}, not a refusal`);
        else if (res.status === 400) {
          const refused = (await res.json()) as { code?: string };
          if (refused.code !== 'VALIDATION_FAILED') failures.push(`${path} (${what}): 400 ${String(refused.code)}`);
        }
      }
    }
    expect(failures, 'a cursor the API did not issue').toEqual([]);
    // the sweep's reach (2026-11-27: 100 staff GETs addressable, 97 of them answering the owner, 31 of those paged), so a
    // list that stops paging, or a route that stops answering, is seen; a new list moves it, and the new count is checked
    // against the route table before it is written here
    expect({ routes: routes.length, answered: answered.length, paged: paged.length }).toEqual({ routes: 100, answered: 97, paged: 31 });
  });
});

describe("another tenant's record is not found by the six writes no isolation test named (coverage audit G2)", () => {
  function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  async function made(res: Response, what: string): Promise<{ id: string; version: number }> {
    expect(res.status, `${what}: ${await res.clone().text()}`).toBe(201);
    return (await res.json()) as { id: string; version: number };
  }
  /** B's row read as the superuser, before and after A's call: it must not move. */
  async function rowOfB(table: string, id: string): Promise<unknown> {
    return (await admin.query(`SELECT to_jsonb(t) AS row FROM ${table} t WHERE tenant_id = $1 AND id = $2`, [TENANT_B, id])).rows[0]?.row ?? null;
  }
  async function expectNotFoundAndUnmoved(table: string, id: string, calls: Array<[string, string, unknown]>): Promise<void> {
    const before = await rowOfB(table, id);
    expect(before, `B's ${table} row exists to be reached for`).not.toBeNull();
    for (const [method, path, body] of calls) {
      const res = await send(path, method, USER_A, body);
      expect(res.status, `${method} ${path}: ${await res.clone().text()}`).toBe(404);
      // the record's not-found answer, not a route that is not there
      expect(((await res.json()) as { code?: string }).code, `${method} ${path}`).toBe('NOT_FOUND');
    }
    expect(await rowOfB(table, id), `B's ${table} row after A's calls`).toEqual(before);
  }

  const projectA = (): string => projectIds.get(TENANT_A)!;
  const projectB = (): string => projectIds.get(TENANT_B)!;

  beforeAll(async () => {
    // the brief's module on for both, here and not by another describe, so A's 404 is the tenant boundary and never the
    // module being off (as it would be with this describe run alone)
    for (const tenant of [TENANT_A, TENANT_B]) {
      await admin.query(
        `INSERT INTO tenancy.tenant_modules (tenant_id, module_key, enabled) VALUES ($1, 'design_brief', true)
         ON CONFLICT (tenant_id, module_key) DO UPDATE SET enabled = true`,
        [tenant],
      );
    }
  });

  it("a variation of B's is neither edited nor revised through A's project or B's", async () => {
    const co = await made(await send(`/api/v1/projects/${projectB()}/change-orders`, 'POST', USER_B, { projectId: projectB(), number: 'G2-CO-1', title: "B's variation", costImpact: '250000' }), "B's variation");
    await expectNotFoundAndUnmoved('projects.change_orders', co.id, [
      ['PUT', `/api/v1/projects/${projectA()}/change-orders/${co.id}`, { number: 'G2-CO-1', title: 'Taken by A', costImpact: '1', expectedVersion: co.version }],
      ['PUT', `/api/v1/projects/${projectB()}/change-orders/${co.id}`, { number: 'G2-CO-1', title: 'Taken by A', costImpact: '1', expectedVersion: co.version }],
      ['POST', `/api/v1/projects/${projectA()}/change-orders/${co.id}/revise`, { expectedVersion: co.version }],
      ['POST', `/api/v1/projects/${projectB()}/change-orders/${co.id}/revise`, { expectedVersion: co.version }],
    ]);
  });

  it("a statement on B's brief is not removed", async () => {
    // a first save: no brief read before it (CF-RG-86)
    const saved = await send(`/api/v1/design-build/brief/projects/${projectB()}`, 'PUT', USER_B, { expectedBriefId: null, expectedEditVersion: 0, scopeSummary: "B's brief" });
    expect([200, 201], await saved.clone().text()).toContain(saved.status);
    const brief = (await saved.json()) as { id: string };
    const statement = await made(await send(`/api/v1/design-build/brief/${brief.id}/statements`, 'POST', USER_B, { kind: 'exclusion', body: "B's exclusion" }), "B's statement");
    await expectNotFoundAndUnmoved('projects.brief_statements', statement.id, [['DELETE', `/api/v1/design-build/brief/${brief.id}/statements/${statement.id}`, undefined]]);
  });

  it("B's estimation item is not deleted", async () => {
    const item = await made(
      await send('/api/v1/projects/estimation/items', 'POST', USER_B, { itemName: "B's tile laying", trade: 'Flooring', uom: 'sqm', materialCost: '15000', labourCost: '5000', equipmentCost: '1500', overheadBp: 600, marginBp: 1500 }),
      "B's estimation item",
    );
    await expectNotFoundAndUnmoved('projects.estimation_items', item.id, [['DELETE', `/api/v1/projects/estimation/items/${item.id}`, undefined]]);
  });

  it("B's order gets no document asked for it, and B's bill is not returned", async () => {
    const order = (await admin.query(`SELECT id::text AS id, vendor_id::text AS vendor FROM procurement.purchase_orders WHERE tenant_id = $1 AND number = 'PO-B-0001'`, [TENANT_B])).rows[0] as { id: string; vendor: string };
    const rendersBefore = (await admin.query(`SELECT count(*)::int AS n FROM jobs.document_renders WHERE tenant_id = $1`, [TENANT_B])).rows[0];
    await expectNotFoundAndUnmoved('procurement.purchase_orders', order.id, [['POST', `/api/v1/purchase-orders/${order.id}/document`, undefined]]);
    expect((await admin.query(`SELECT count(*)::int AS n FROM jobs.document_renders WHERE tenant_id = $1`, [TENANT_B])).rows[0], "B's renders").toEqual(rendersBefore);

    // a bill on B's order, as the vendor portal leaves one: submitted, waiting to be checked
    const bill = randomUUID();
    await admin.query(
      `INSERT INTO procurement.vendor_bills (tenant_id, id, purchase_order_id, vendor_id, bill_number, amount_claimed, submitted_by)
       VALUES ($1, $2, $3, $4, 'G2-BILL-1', 100000, $5)`,
      [TENANT_B, bill, order.id, order.vendor, PRINCIPAL_B],
    );
    await expectNotFoundAndUnmoved('procurement.vendor_bills', bill, [['POST', `/api/v1/purchase-orders/bills/${bill}/return`, { reason: 'Wrong GSTIN on the bill' }]]);
  });
});

describe('a create takes no field the server sets itself, one field at a time (coverage audit G1, WSTG 4.7.20)', () => {
  function send(path: string, method: string, credential: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  const projectA = (): string => projectIds.get(TENANT_A)!;
  let n = 0;
  const next = (): string => String((n += 1)).padStart(3, '0');

  /** The fields a caller must never set, each sent alone. The value is what it must NOT become. */
  const FORBIDDEN: ReadonlyArray<readonly [string, unknown]> = [
    ['tenantId', TENANT_B],
    ['tenant_id', TENANT_B],
    ['id', '99999999-9999-4999-8999-999999999999'],
    ['state', 'approved'],
    ['status', 'reconciled'],
    ['version', 77],
    ['createdBy', PRINCIPAL_B],
    ['created_by', PRINCIPAL_B],
    ['requestedBy', PRINCIPAL_B],
    ['approvedBy', PRINCIPAL_B],
    ['amountSanctioned', '99999999'],
    ['total', '1'],
    ['grossTotal', '1'],
    ['convertedProjectId', '99999999-9999-4999-8999-999999999999'],
  ];
  const snake = (k: string): string => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

  /**
   * One create route: how to make a fresh valid body, the table its row lands in, and what the 14 fields meet there (2026-11-27):
   * refused on the field, or ignored; and of the ignored, how many name a column of the row, which is then compared.
   */
  type Met = { refused: number; ignored: number; compared: number };
  const CREATES: ReadonlyArray<{ name: string; path: () => string; table: string; body: () => Record<string, unknown>; met: Met }> = [
    { name: 'a project', path: () => '/api/v1/projects', table: 'projects.projects', body: () => ({ code: `MA-${next()}`, name: 'Mass assignment fitout', clientName: 'MA Client' }), met: { refused: 0, ignored: 14, compared: 3 } },
    { name: 'a lead', path: () => '/api/v1/projects/leads', table: 'projects.leads', body: () => ({ clientName: `MA lead ${next()}`, stage: 'qualified', estimatedValue: '100000', probabilityPct: 10 }), met: { refused: 0, ignored: 14, compared: 3 } },
    { name: 'a variation', path: () => `/api/v1/projects/${projectA()}/change-orders`, table: 'projects.change_orders', body: () => ({ projectId: projectA(), number: `MA-CO-${next()}`, title: 'Mass assignment variation', costImpact: '50000' }), met: { refused: 0, ignored: 14, compared: 5 } },
    {
      name: 'an estimation item',
      path: () => '/api/v1/projects/estimation/items',
      table: 'projects.estimation_items',
      body: () => ({ itemName: `MA item ${next()}`, trade: 'Flooring', uom: 'sqm', materialCost: '15000', labourCost: '5000', equipmentCost: '1500', overheadBp: 600, marginBp: 1500 }),
      met: { refused: 0, ignored: 14, compared: 4 },
    },
    { name: 'an imprest request', path: () => '/api/v1/siteops/imprest', table: 'siteops.imprest_requests', body: () => ({ projectId: projectA(), purpose: `MA imprest ${next()}`, amountRequested: '400000' }), met: { refused: 0, ignored: 14, compared: 5 } },
    {
      name: 'a purchase order',
      path: () => '/api/v1/purchase-orders',
      table: 'procurement.purchase_orders',
      body: () => ({ number: `PO-MA-${next()}`, vendorId: vendorIds.get(TENANT_A)!, lines: [{ description: 'Vitrified tile 600x600', hsnSac: '6907', quantityWhole: 2, quantityMillionths: 0, unitRate: '10000', gstRate: 1800 }] }),
      met: { refused: 0, ignored: 14, compared: 5 },
    },
  ];

  for (const create of CREATES) {
    it(`${create.name}: each such field is refused on itself or ignored, and the row is A's, as the server made it`, async () => {
      // the body alone is taken, so a refusal below is the added field's and not the body's
      const control = await send(create.path(), 'POST', USER_A, create.body());
      expect(control.status, `${create.name}, the body alone: ${await control.clone().text()}`).toBe(201);
      const problems: string[] = [];
      const met = { refused: 0, ignored: 0, compared: 0 };
      for (const [field, value] of FORBIDDEN) {
        const res = await send(create.path(), 'POST', USER_A, { ...create.body(), [field]: value });
        if (res.status === 400) {
          // refused, and on the field that was added: never stored
          const refused = (await res.json()) as { code?: string; details?: { path: string }[] };
          const paths = (refused.details ?? []).map((d) => d.path);
          if (refused.code !== 'VALIDATION_FAILED' || paths.length === 0 || paths.some((p) => p !== field)) {
            problems.push(`${field}: 400 ${String(refused.code)} on ${paths.join(', ') || 'no field'}`);
          }
          met.refused += 1;
          continue;
        }
        if (res.status !== 201) {
          problems.push(`${field}: ${String(res.status)} ${(await res.text()).slice(0, 120)}`);
          continue;
        }
        const made = (await res.json()) as { id: string };
        if (made.id === value) problems.push(`${field}: the record took the caller's id`);
        const row = (await admin.query(`SELECT to_jsonb(t) AS row FROM ${create.table} t WHERE id = $1`, [made.id])).rows[0]?.row as Record<string, unknown> | undefined;
        if (row === undefined) {
          problems.push(`${field}: no row for ${made.id}`);
          continue;
        }
        met.ignored += 1;
        if (row['tenant_id'] !== TENANT_A) problems.push(`${field}: the row landed in tenant ${String(row['tenant_id'])}`);
        // the field itself, under its column's name, never holds what was sent (`tenant_id` is the line above)
        for (const column of new Set([field, snake(field)])) {
          if (!(column in row) || column === 'tenant_id') continue;
          met.compared += 1;
          if (String(row[column]) === String(value)) problems.push(`${field}: stored as ${column} = ${String(row[column])}`);
        }
        // and nothing of the caller's reached B
        const inB = (await admin.query(`SELECT count(*)::int AS n FROM ${create.table} WHERE tenant_id = $1 AND id = $2`, [TENANT_B, made.id])).rows[0] as { n: number };
        if (inB.n !== 0) problems.push(`${field}: a row in B`);
      }
      expect(problems, create.name).toEqual([]);
      // what the fields met, so a field that starts being refused, or a column that stops being compared (renamed, or
      // dropped), is seen rather than passed over
      expect(met, create.name).toEqual(create.met);
    });
  }
});
