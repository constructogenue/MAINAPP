import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '../support/fixtures';
import { db, sqlFixture } from '../support/db';
import { bug } from '../support/known-bugs';
import { WORLD_MS, getWorld, testCtx, holdWorld, releaseWorld } from './_helpers-b';

// The shared world is held for each test, across workers (`holdWorld`): its tenants' rows are what the probes count.
test.beforeEach(async () => {
  await holdWorld(test);
});
test.afterEach(() => {
  releaseWorld();
});

/**
 * T-SEC-248 … 252: row-level security at the database layer, read from the
 * catalogue and exercised as `app_runtime` with B's tenant set.
 *
 * Plan deviation (rule from the owner): the suite gets no new database login,
 * so `dbRuntime(tenantId, fn)` does not exist. `sqlFixture` is the one door that
 * runs as `app_runtime`; it commits, so every statement here is written to end
 * in an error that rolls it back (a division by zero, or a cast that carries the
 * count in its message), and the one thing a statement may do is be refused.
 */

const NAME = /^[a-z_0-9]+\.[a-z_0-9]+$/;
const NAME_PART = /^[a-z_0-9]+$/;

interface Granted {
  readonly t: string;
  readonly select: boolean;
  readonly insert: boolean;
  /** Holds UPDATE on the table or on at least one column of it (finance.client_invoices and procurement.stock_movements hold only columns). */
  readonly update: boolean;
  /** A column an UPDATE may name: the tenant key where the whole table is granted, else the first granted column. */
  readonly updateColumn: string | null;
}

/** Every table `app_runtime` holds a privilege on, with the privileges that matter here. Tables of the job queue (no tenant column) are listed apart. */
async function granted(): Promise<{ tenant: Granted[]; other: string[] }> {
  const rows = await db.many(
    `SELECT n.nspname || '.' || c.relname AS t,
            has_table_privilege('app_runtime', c.oid, 'SELECT') AS sel,
            has_table_privilege('app_runtime', c.oid, 'INSERT') AS ins,
            has_any_column_privilege('app_runtime', c.oid, 'UPDATE') AS upd,
            has_table_privilege('app_runtime', c.oid, 'UPDATE') AS upd_table,
            (SELECT a.attname FROM pg_attribute a
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege('app_runtime', c.oid, a.attnum, 'UPDATE')
              ORDER BY a.attnum LIMIT 1) AS upd_col,
            EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS has_tenant_id
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
        AND (has_any_column_privilege('app_runtime', c.oid, 'SELECT') OR has_any_column_privilege('app_runtime', c.oid, 'INSERT')
             OR has_any_column_privilege('app_runtime', c.oid, 'UPDATE') OR has_table_privilege('app_runtime', c.oid, 'DELETE'))
      ORDER BY 1`,
  );
  const tenant: Granted[] = [];
  const other: string[] = [];
  for (const r of rows) {
    const t = String(r['t']);
    if (!NAME.test(t)) throw new Error(`unexpected table name ${t}`);
    if (r['has_tenant_id'] === true || t === 'tenancy.tenants') {
      const update = r['upd'] === true;
      // a column-granted table is updated through a column it is granted: `has_table_privilege(…, 'UPDATE')` is false for it
      const key = t === 'tenancy.tenants' ? 'id' : 'tenant_id';
      const column = update ? (r['upd_table'] === true ? key : String(r['upd_col'])) : null;
      if (column !== null && !NAME_PART.test(column)) throw new Error(`unexpected column name ${column} on ${t}`);
      tenant.push({ t, select: r['sel'] === true, insert: r['ins'] === true, update, updateColumn: column });
    } else other.push(t);
  }
  return { tenant, other };
}

function pgCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : `no code: ${error instanceof Error ? error.message.slice(0, 120) : String(error)}`;
}

/**
 * Tables A's world holds no row in, because no route of the staff API writes one (checked against the contract's routes
 * and a grep of the services for an INSERT). Every other tenant table holds a row of A's: `buildVictim` makes them through
 * the API, so a count of 0 as B means A's rows are hidden, not that there were none.
 */
const EMPTY_FOR_A = [
  // no route writes a vendor's bank account: the table is read for payment files and written by no API (services/procurement/src/application/vendors.ts says only that no read touches it)
  'procurement.vendor_bank_accounts',
  // read by the project roll-up (services/projects/src/application/rollup.ts loadHealthThreshold, which falls back to a default); nothing writes it
  'projects.health_thresholds',
  // written only by the Tally connector's own calls (services/finance/src/infrastructure/voucher-queue.ts), which need a connector credential the suite does not hold
  'tenancy.connector_instances',
];

test("T-SEC-248 · RLS behaviour over every tenant table (generated): as app_runtime with B's context, A's rows are invisible, unchangeable and cannot be planted", async () => {
  test.setTimeout(test.info().timeout + WORLD_MS + 240_000);
  const w = await getWorld();
  const { tenant: tables } = await granted();
  expect(tables.length, 'tenant tables app_runtime holds a grant on (the pass-02 inventory counts 86, tenancy.tenants included; 87 with number_series_counters, 0128; 86 since 0143 dropped workflow.events, RPT-A-5)').toBe(86);
  const A = w.a.tenant.id;
  const B = w.b.tenant.id;
  const outcome: Record<string, { select: number | string; update: string; insert: string }> = {};
  const holdsNothing: string[] = [];
  for (const { t, select, insert, update, updateColumn } of tables) {
    const key = t === 'tenancy.tenants' ? 'id' : 'tenant_id';
    // the superuser's own count of A's rows: a 0 seen as B proves nothing unless A has rows to hide
    if (Number(await db.value(`SELECT count(*)::int FROM ${t} WHERE ${key} = $1`, [A])) === 0) holdsNothing.push(t);
    const o = { select: 'n/a' as number | string, update: 'no grant', insert: 'no grant' };
    if (select) {
      const rows = await sqlFixture('T-SEC-248: read as app_runtime with B\'s tenant set; there is no dbRuntime login', B, `SELECT count(*)::int AS n FROM ${t} WHERE ${key} = $2 AND $1::uuid IS NOT NULL`, [A]);
      o.select = Number(rows[0]?.['n']);
    }
    if (update) {
      // changes nothing when RLS holds; a count carried in a cast error rolls it back whatever it did
      try {
        await sqlFixture(
          'T-SEC-248: update A\'s rows as app_runtime with B\'s tenant set; always rolled back by the cast',
          B,
          `WITH u AS (UPDATE ${t} SET ${updateColumn ?? key} = ${updateColumn ?? key} WHERE ${key} = $2 AND $1::uuid IS NOT NULL RETURNING 1) SELECT CAST('updated=' || count(*)::text AS int) FROM u`,
          [A],
        );
        o.update = 'no error';
      } catch (error) {
        o.update = error instanceof Error && error.message.includes('"updated=0"') ? 'updated=0' : pgCode(error) + ' ' + (error instanceof Error ? error.message.slice(0, 80) : '');
      }
    }
    if (insert) {
      try {
        await sqlFixture(
          'T-SEC-248: plant a row of A\'s as app_runtime with B\'s tenant set; always rolled back by the cast',
          B,
          `WITH i AS (INSERT INTO ${t} (${key}) SELECT $2::uuid WHERE $1::uuid IS NOT NULL RETURNING 1) SELECT CAST('inserted=' || count(*)::text AS int) FROM i`,
          [A],
        );
        o.insert = 'no error';
      } catch (error) {
        o.insert = pgCode(error);
      }
    }
    outcome[t] = o;
  }
  const expected = Object.fromEntries(
    tables.map(({ t, select, insert, update }) => [
      t,
      { select: select ? 0 : 'n/a', update: update ? 'updated=0' : 'no grant', insert: insert ? '42501' : 'no grant' },
    ]),
  );
  expect(outcome, "per table: A's rows counted, updated and planted, as B").toEqual(expected);
  // the two tables that hold UPDATE on columns only are in the comparison, and A's rows in them are not updatable by B
  expect(
    ['finance.client_invoices', 'procurement.stock_movements'].map((t) => [t, outcome[t]?.update]),
    "column-granted tables: an UPDATE of a granted column, as B, reaches none of A's rows",
  ).toEqual([
    ['finance.client_invoices', 'updated=0'],
    ['procurement.stock_movements', 'updated=0'],
  ]);
  // Not testable as planned, for the tables in EMPTY_FOR_A, on the SELECT and UPDATE halves: A holds no row in them (no route
  // makes one), so a 0 or an updated=0 as B shows no row hidden. Their INSERT half is real: a planted row is refused with 42501
  // whether or not the table holds anything.
  // jobs.tenant_exports is left out of the comparison: T-SEC-237 exports A, which fills it, and the runner decides whether that ran first
  expect(holdsNothing.filter((t) => t !== 'jobs.tenant_exports').sort(), "tables A holds no row in (select/update unproven there)").toEqual(EMPTY_FOR_A);
});

test('T-SEC-249 · RLS catalogue: every runtime-granted table has ENABLE + FORCE and the restrictive/permissive pair', async () => {
  const { tenant: tables, other } = await granted();
  const names = tables.map((x) => x.t);
  const rows = await db.many(
    `SELECT n.nspname || '.' || c.relname AS t, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
            count(*) FILTER (WHERE p.polpermissive AND p.polcmd = '*')::int AS permissive_all,
            count(*) FILTER (WHERE NOT p.polpermissive AND p.polcmd = '*')::int AS restrictive_all
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace LEFT JOIN pg_policy p ON p.polrelid = c.oid
      WHERE n.nspname || '.' || c.relname = ANY($1::text[])
      GROUP BY 1, 2, 3 ORDER BY 1`,
    [names],
  );
  expect(rows.map((r) => String(r['t'])).sort(), 'every granted tenant table is in the catalogue').toEqual([...names].sort());
  const lacking = rows
    .filter((r) => !(r['enabled'] === true && r['forced'] === true && Number(r['permissive_all']) >= 1 && Number(r['restrictive_all']) >= 1))
    .map((r) => `${String(r['t'])}: enabled=${String(r['enabled'])} forced=${String(r['forced'])} permissive=${String(r['permissive_all'])} restrictive=${String(r['restrictive_all'])}`);
  expect(lacking, 'granted tenant tables lacking ENABLE, FORCE or either policy').toEqual([]);
  // no exceptions: the runtime role holds no table privilege in pgboss since RPT-C-15 (it enqueues through `pgboss.enqueue`), and none outside the tenant model
  expect(other.filter((t) => t.startsWith('pgboss.')), 'granted pgboss tables: none').toEqual([]);
  expect(other, 'granted tables outside the tenant model: none').toEqual([]);
});

test('T-SEC-250 · pgboss tables: app_runtime holds SELECT/INSERT and pgboss.job has no RLS', { tag: ['@bug'] }, async () => {
  const tables = (await db.many(`SELECT c.relname AS t, c.relrowsecurity AS rls FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgboss' AND c.relkind IN ('r', 'p') ORDER BY 1`)).map((r) => ({
    t: String(r['t']),
    rls: r['rls'] === true,
  }));
  expect(tables.map((x) => x.t), 'the job queue has its tables').toContain('job');
  const priv = async (priv: string): Promise<boolean> => Boolean(await db.value(`SELECT has_table_privilege('app_runtime', 'pgboss.job', $1)`, [priv]));
  const got = { select: await priv('SELECT'), insert: await priv('INSERT') };
  await bug('RPT-C-15', {
    symptom: async () => {
      expect(got, 'app_runtime on pgboss.job today').toEqual({ select: true, insert: true });
      expect(tables.find((x) => x.t === 'job')?.rls, 'RLS on pgboss.job today').toBe(false);
    },
    fixed: async () => {
      expect(got, 'app_runtime on pgboss.job, fixed: no grant (enqueue through a definer function)').toEqual({ select: false, insert: false });
      // every table of the schema, not only pgboss.job: none is selectable or insertable by the runtime role
      const held = await db.many(
        `SELECT c.relname AS t, has_table_privilege('app_runtime', c.oid, 'SELECT') AS sel, has_table_privilege('app_runtime', c.oid, 'INSERT') AS ins
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgboss' AND c.relkind IN ('r', 'p') ORDER BY 1`,
      );
      expect(held.length, 'the schema has tables to hold nothing on').toBeGreaterThan(1);
      expect(held.filter((r) => r['sel'] === true || r['ins'] === true).map((r) => String(r['t'])), 'pgboss tables the runtime role can read or write').toEqual([]);
      // what it holds is EXECUTE on the one function that adds a job (migration 0160) ...
      expect(Boolean(await db.value(`SELECT has_function_privilege('app_runtime', 'pgboss.enqueue(text, jsonb)', 'EXECUTE')`)), 'EXECUTE on pgboss.enqueue').toBe(true);
      // ... which refuses a queue other than its two, as the runtime role, in the words of the migration
      const tenantId = String((await db.one(`SELECT id::text AS id FROM tenancy.tenants WHERE slug LIKE 'rg-%' ORDER BY slug LIMIT 1`))['id']);
      await expect(
        sqlFixture('the runtime role asks pgboss.enqueue for a queue it may not use: a refusal is the subject', tenantId, `SELECT pgboss.enqueue($2, '{}'::jsonb) WHERE $1::uuid = tenancy.current_tenant_id()`, ['not-a-request-queue']),
      ).rejects.toThrow('a request may not add a job to queue not-a-request-queue');
    },
  });
});

test('T-SEC-251 · Tenant row delete cascade: app_runtime may DELETE tenancy.tenants and every tenant table, audit_events included, cascades from it', { tag: ['@bug'] }, async () => {
  const priv = async (p: string): Promise<boolean> => Boolean(await db.value(`SELECT has_table_privilege('app_runtime', 'tenancy.tenants', $1)`, [p]));
  const grants = { delete: await priv('DELETE'), insert: await priv('INSERT'), update: await priv('UPDATE') };
  const cascading = await db.many(
    `SELECT con.conrelid::regclass::text AS child, con.confdeltype AS del
       FROM pg_constraint con
      WHERE con.contype = 'f' AND con.confrelid = 'tenancy.tenants'::regclass
      ORDER BY 1`,
  );
  const cascades = cascading.filter((r) => r['del'] === 'c').map((r) => String(r['child']));
  await bug('RPT-C-17', {
    symptom: async () => {
      expect(grants.delete, 'DELETE on tenancy.tenants is granted today').toBe(true);
      expect(cascades.length, 'foreign keys to tenancy.tenants that cascade on delete (the plan counted 85 on the audit baseline; 86 with number_series_counters, 0128)').toBe(86);
      expect(cascades, 'the audit trail is among them').toContain('workflow.audit_events');
    },
    fixed: async () => {
      expect(grants, 'no DELETE, INSERT or UPDATE on tenancy.tenants').toEqual({ delete: false, insert: false, update: false });
      expect(cascades, 'no foreign key to tenancy.tenants cascades').toEqual([]);
      // the keys are all still there, each refusing the delete (the plan row: ON DELETE RESTRICT), the audit trail's among them;
      // 85 since 0143 dropped workflow.events with its key (RPT-A-5, fix-plan "Fixed branches changed with their fix, RPT-A-5")
      expect(cascading.length, 'foreign keys to tenancy.tenants').toBe(85);
      expect(cascading.filter((r) => r['del'] !== 'r').map((r) => String(r['child'])), 'keys that do not RESTRICT').toEqual([]);
      expect(cascading.map((r) => String(r['child']))).toContain('workflow.audit_events');
    },
  });
});

/** The text of the service `name` in a compose file, up to the next service. */
function service(file: string, name: string): string | null {
  const text = readFileSync(join(process.cwd(), file), 'utf8').replace(/\r/g, '');
  const m = new RegExp(`^ {2}${name}:\\n([\\s\\S]*?)(?=^ {2}\\S|(?![\\s\\S]))`, 'm').exec(text);
  return m === null ? null : (m[1] ?? '');
}

test('T-SEC-252 · Worker connects as least-privilege roles only', async () => {
  test.setTimeout(test.info().timeout + WORLD_MS);
  // Plan deviation: `docker compose config` and `docker inspect` are not run by this suite. The worker's
  // DSNs are read from the compose files themselves (the base file, and the review overlay if it overrides the worker).
  const base = service('docker-compose.yml', 'worker');
  if (base === null) throw new Error('docker-compose.yml has no worker service');
  const review = service('docker-compose.review.yml', 'worker');
  const dsns: Record<string, string> = {};
  for (const block of [base, review ?? '']) {
    for (const m of block.matchAll(/^\s+([A-Z_]*DATABASE_URL):\s*(\S+)\s*$/gm)) dsns[m[1] ?? ''] = m[2] ?? '';
  }
  const users = Object.fromEntries(Object.entries(dsns).map(([k, v]) => [k, /^postgres(?:ql)?:\/\/([^:@/]+)[:@]/.exec(v)?.[1] ?? 'unparsed']));
  expect(users, "the worker's database URLs name only the runtime and jobs roles").toEqual({ RUNTIME_DATABASE_URL: 'app_runtime', JOBS_DATABASE_URL: 'app_jobs' });

  const roles = await db.many(`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY 1`, [['app_jobs', 'app_runtime']]);
  expect(roles.map((r) => ({ name: String(r['rolname']), super: r['rolsuper'], bypass: r['rolbypassrls'] }))).toEqual([
    { name: 'app_jobs', super: false, bypass: false },
    { name: 'app_runtime', super: false, bypass: false },
  ]);

  // The live sessions. Plan deviation: `docker inspect` is not run, so the worker's own sessions cannot be picked out by its
  // container address, and the worker sets no application_name either. So the check is wider than the worker: no session
  // from any client other than this runner's own host is a superuser or bypasses RLS, whatever role it connects as. The
  // runner's host is the address this very query arrives from (`inet_client_addr()`); the loopback is local to the database
  // container. A container's session as `cog` (the bootstrap superuser) would fail this.
  const w = await getWorld();
  const warm = await testCtx().as(w.a.admin).get('/api/v1/projects');
  expect(warm.status, 'a staff call, so the API holds a connection of its own').toBe(200);
  const sessions = await db.many(
    `SELECT a.usename, a.client_addr::text AS addr, r.rolsuper, r.rolbypassrls
       FROM pg_stat_activity a LEFT JOIN pg_roles r ON r.rolname = a.usename
      WHERE a.datname = current_database() AND a.client_addr IS NOT NULL
        AND NOT a.client_addr <<= inet '127.0.0.0/8' AND a.client_addr <> inet '::1'
        AND a.client_addr <> inet_client_addr()`,
  );
  // the count is not fixed (pools open and close connections); one is the least that shows the query can see the API at all
  expect(sessions.length, 'sessions from clients other than the runner').toBeGreaterThanOrEqual(1);
  expect(
    sessions.filter((s) => s['rolsuper'] !== false || s['rolbypassrls'] !== false).map((s) => `${String(s['usename'])} from ${String(s['addr'])}`),
    'sessions from any other client that are a superuser or bypass RLS',
  ).toEqual([]);
});
