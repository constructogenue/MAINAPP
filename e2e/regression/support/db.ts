import { createHash } from 'node:crypto';
import pg from 'pg';
import { DB_NAME, DB_URL } from './env';

/**
 * Database access for the regression suite: read-only for assertions, and one
 * fenced door for preconditions no API can create.
 *
 * READS connect as the bootstrap superuser on purpose — it bypasses row-level
 * security, so a test can see every tenant's rows and prove one tenant's write
 * did not land in another. Being the most dangerous connection in the suite,
 * it is fenced by the server, not by reading the text:
 * - only a query is accepted: the statement must start with `SELECT`, `WITH`,
 *   `VALUES` or `TABLE` — no `COPY`, `SET`, `DO`, `CALL` or utility command;
 * - every read runs in its own `BEGIN READ ONLY … ROLLBACK`, so a write
 *   (`INSERT`, `UPDATE`, `DELETE`, `SELECT … INTO`, `SELECT … FOR UPDATE`,
 *   `nextval`, `setval`) fails "cannot execute … in a read-only transaction";
 *   and because settings are transactional, even a `set_config(…, false)`
 *   that tries to lift the fence is undone by the ROLLBACK before the
 *   connection serves the next read;
 * - every read is a NAMED prepared statement, which forces the extended
 *   protocol, and a prepared statement cannot hold more than one command —
 *   `SELECT 1; DELETE …` is refused (pg sends simple, multi-statement queries
 *   whenever a query has no parameters and no name);
 * - on first connect the pool checks `current_database()` is the regression
 *   database, so a hand-set URL whose query string overrides the path is
 *   caught.
 * A superuser keeps some powers even inside a read-only transaction, callable
 * from a query: signalling backends, reloading or reading server files, large
 * objects, session-level advisory locks (which outlive the ROLLBACK), WAL and
 * statistics controls. Those are refused by name below. The complete fix is a
 * non-superuser reader holding `pg_read_all_data` and `BYPASSRLS` — a
 * cluster-wide login that bypasses row-level security, which is the owner's
 * decision, recorded rather than made here.
 *
 * PRECONDITIONS (`sqlFixture`) run on a separate pool, inside a transaction
 * that has become `app_runtime` — the API's own role — with the tenant set, so
 * the RLS policies confine the statement to that one tenant whatever its WHERE
 * clause says. Only a tenant the suite provisioned (`rg-…`) is accepted.
 */

export type Row = Record<string, unknown>;

/** The read pool, opened (and its database checked) once, on first use. */
let reader: Promise<pg.Pool> | null = null;
let writer: pg.Pool | null = null;

/** A prepared-statement name tied to the statement's text, so one name never means two statements on a connection. */
const named = (sql: string): string => `rg_${createHash('sha256').update(sql).digest('hex').slice(0, 24)}`;

/** A query, and nothing else: the first keyword after any leading comments. */
const QUERY = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(select|with|values|table)\b/i;

/** Superuser powers a read-only transaction does not remove, callable from a query. */
const SUPERUSER_ESCAPES =
  /\b(program|copy|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile\w*|pg_read_file|pg_read_binary_file|pg_ls_\w+|pg_stat_file|pg_file_\w+|pg_advisory\w*|pg_try_advisory\w*|pg_switch_wal|pg_create_restore_point|pg_promote|pg_stat_reset\w*|pg_log_backend_memory_contexts|pg_import_system_collations|lo_\w+|dblink\w*)\b/i;

/**
 * A read-only pool on `url`, refusing unless it reaches the regression
 * database. Exported so the refusal itself can be tested.
 */
export async function openReadPool(url: string): Promise<pg.Pool> {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const sql = 'SELECT current_database() AS db';
  try {
    const { rows } = await pool.query<{ db: string }>({ name: named(sql), text: sql });
    const name = rows[0]?.db;
    if (name !== DB_NAME) throw new Error(`refusing: connected to "${String(name)}", the regression suite only uses "${DB_NAME}"`);
  } catch (error) {
    await pool.end();
    throw error;
  }
  return pool;
}

function readPool(): Promise<pg.Pool> {
  reader ??= openReadPool(DB_URL);
  return reader;
}

function writePool(): pg.Pool {
  if (writer === null) writer = new pg.Pool({ connectionString: DB_URL, max: 2 });
  return writer;
}

async function read(sql: string, params: readonly unknown[]): Promise<Row[]> {
  if (!QUERY.test(sql)) throw new Error(`db helper is read-only and accepts only a query (SELECT, WITH, VALUES, TABLE): ${sql.slice(0, 80)}`);
  if (SUPERUSER_ESCAPES.test(sql)) throw new Error(`db helper is read-only and refuses superuser escapes: ${sql.slice(0, 80)}`);
  const client = await (await readPool()).connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    const { rows } = await client.query({ name: named(sql), text: sql, values: [...params] });
    return rows as Row[];
  } finally {
    // ROLLBACK, never COMMIT: whatever the statement changed — a setting
    // included — is undone before this connection serves another read
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

export const db = {
  /** Every row. */
  many: (sql: string, params: readonly unknown[] = []): Promise<Row[]> => read(sql, params),
  /** Exactly one row, or a failure that says how many came back. */
  async one(sql: string, params: readonly unknown[] = []): Promise<Row> {
    const rows = await read(sql, params);
    if (rows.length !== 1) throw new Error(`expected exactly one row, got ${String(rows.length)}: ${sql.slice(0, 120)}`);
    return rows[0] as Row;
  },
  /** Zero or one row. */
  async maybe(sql: string, params: readonly unknown[] = []): Promise<Row | undefined> {
    const rows = await read(sql, params);
    if (rows.length > 1) throw new Error(`expected at most one row, got ${String(rows.length)}: ${sql.slice(0, 120)}`);
    return rows[0];
  },
  /** A single scalar: `SELECT count(*) …` and the like. */
  async value<T = unknown>(sql: string, params: readonly unknown[] = []): Promise<T> {
    const row = await this.one(sql, params);
    return Object.values(row)[0] as T;
  },
};

/** The version a decision on this order has to name: it is refused on any other (RPT-D-3). */
export async function orderVersion(id: string): Promise<number> {
  return Number(await db.value(`SELECT version FROM procurement.purchase_orders WHERE id = $1`, [id]));
}

/** The grants version a role's save has to name (CF-RG-07). */
export async function grantsVersion(tenantId: string, roleKey: string): Promise<number> {
  return Number(await db.value(`SELECT grants_version FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = $2`, [tenantId, roleKey]));
}

/** The active chain a chain save has to name, null before the first (CF-RG-07): each save makes a new chain. */
export async function activeChainId(tenantId: string, entityType: string): Promise<string | null> {
  const [row] = await db.many(
    `SELECT id::text AS id FROM workflow.approval_chains WHERE tenant_id = $1 AND entity_type = $2 AND is_active`,
    [tenantId, entityType],
  );
  return row === undefined ? null : String(row['id']);
}

/** The format version a numbering save has to name, 0 before the first (CF-RG-07). */
export async function seriesFormatVersion(tenantId: string, moduleType: string): Promise<number> {
  return Number(
    await db.value(
      `SELECT COALESCE((SELECT format_version FROM procurement.number_series WHERE tenant_id = $1 AND module_type = $2), 0)`,
      [tenantId, moduleType],
    ),
  );
}

/** The version a save of the organisation's details has to name, 0 before the first (CF-RG-07). */
export async function companyVersion(tenantId: string): Promise<number> {
  return Number(await db.value(`SELECT COALESCE((SELECT version FROM tenancy.company_profile WHERE tenant_id = $1), 0)`, [tenantId]));
}

/** The version a save of the operational defaults has to name, 0 before the first (CF-RG-07). */
export async function operationalVersion(tenantId: string): Promise<number> {
  return Number(await db.value(`SELECT COALESCE((SELECT version FROM tenancy.operational_defaults WHERE tenant_id = $1), 0)`, [tenantId]));
}

/** The version a save of the tax answers has to name, 0 before the first (CF-RG-07). */
export async function taxSetupVersion(tenantId: string): Promise<number> {
  return Number(await db.value(`SELECT COALESCE((SELECT version FROM tenancy.tax_setup WHERE tenant_id = $1), 0)`, [tenantId]));
}

/** The words in force, which a terminology save has to name as `read` (CF-RG-07): a pair with no row is its first word. */
export async function terminologyRead(tenantId: string): Promise<{ boq: string; variation: string; dailyReport: string; vendor: string }> {
  const rows = await db.many(`SELECT term_key, word FROM tenancy.terminology WHERE tenant_id = $1`, [tenantId]);
  const chosen = new Map(rows.map((r) => [String(r['term_key']), String(r['word'])]));
  return {
    boq: chosen.get('boq') ?? 'BOQ',
    variation: chosen.get('variation') ?? 'Variation',
    dailyReport: chosen.get('dailyReport') ?? 'Daily report',
    vendor: chosen.get('vendor') ?? 'Vendor',
  };
}

/** The version a trade package's save has to name: it is refused over any other (CF-RG-07). */
export async function tradeVersion(id: string): Promise<number> {
  return Number(await db.value(`SELECT version FROM projects.trade_packages WHERE id = $1`, [id]));
}

/** The schedule version a replacement of an agreement's stages has to name: it is refused over any other (CF-RG-81). */
export async function stagesVersion(projectId: string): Promise<number> {
  return Number(await db.value(`SELECT stages_version FROM projects.commercial_agreements WHERE project_id = $1`, [projectId]));
}

/** What a brief save has to name (CF-RG-86): the latest version's id and edit count, or none and 0 before the first. */
export async function briefRead(projectId: string): Promise<{ expectedBriefId: string | null; expectedEditVersion: number }> {
  const [row] = await db.many(
    `SELECT id::text AS id, edit_version FROM projects.client_briefs WHERE project_id = $1 ORDER BY version DESC LIMIT 1`,
    [projectId],
  );
  return row === undefined
    ? { expectedBriefId: null, expectedEditVersion: 0 }
    : { expectedBriefId: String(row['id']), expectedEditVersion: Number(row['edit_version']) };
}

/** The version a vendor's TDS profile save has to name: it is refused over any other (CF-RG-63). */
export async function vendorVersion(id: string): Promise<number> {
  return Number(await db.value(`SELECT version FROM procurement.vendors WHERE id = $1`, [id]));
}

/**
 * A precondition no API can create — a disabled principal, a lead owner, a
 * completed task — written straight to the database.
 *
 * `reason` names the missing route, so the list of these calls is also a list
 * of product gaps (report C-4, CF-CRM-07, …). `$1` is bound to `tenantId`; the
 * statement's own parameters follow as `$2…`. It runs as `app_runtime` with
 * `app.tenant_id` set, so row-level security — not this function — confines
 * it to that tenant, and the tenant must be one the suite provisioned.
 */
export async function sqlFixture(reason: string, tenantId: string, sql: string, params: readonly unknown[] = []): Promise<Row[]> {
  if (reason.trim().length < 10) throw new Error('sqlFixture needs a reason naming the missing route');
  const owner = await db.maybe(`SELECT slug FROM tenancy.tenants WHERE id = $1`, [tenantId]);
  if (owner === undefined) throw new Error(`sqlFixture: no tenant ${tenantId} in ${DB_NAME}`);
  if (!String(owner['slug']).startsWith('rg-')) {
    throw new Error(`sqlFixture refuses tenant "${String(owner['slug'])}": only tenants the suite provisioned (rg-…) may be written`);
  }
  const client = await writePool().connect();
  try {
    await client.query('BEGIN');
    const { rows: dbRows } = await client.query<{ db: string }>('SELECT current_database() AS db');
    if (dbRows[0]?.db !== DB_NAME) throw new Error(`refusing: fixture pool is on "${String(dbRows[0]?.db)}"`);
    await client.query('SET LOCAL ROLE app_runtime');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const { rows } = await client.query({ name: named(sql), text: sql, values: [tenantId, ...params] });
    await client.query('COMMIT');
    return rows as Row[];
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * A sequence for the read fence to be tried on (`smoke/foundation.spec.ts`), made by the fixture pool's login, the
 * database's owner, and dropped when `during` settles. Migration 0143 dropped the event stream, whose identity was the
 * schema's only sequence, and a refusal tried on nothing proves nothing. It lives in `public`, which no service's
 * migrations use, under a name unique to this process. A worker killed mid-test leaves its sequence behind; that is
 * accepted, since every run starts from a fresh regression database.
 */
export async function withProbeSequence<T>(during: (name: string) => Promise<T>): Promise<T> {
  const name = `public.rg_probe_seq_${String(process.pid)}`;
  const pool = writePool();
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ db: string }>('SELECT current_database() AS db');
    if (rows[0]?.db !== DB_NAME) throw new Error(`refusing: fixture pool is on "${String(rows[0]?.db)}"`);
    await client.query(`CREATE SEQUENCE IF NOT EXISTS ${name}`);
  } finally {
    client.release();
  }
  try {
    return await during(name);
  } finally {
    await pool.query(`DROP SEQUENCE IF EXISTS ${name}`);
  }
}

/**
 * Suspend a tenant the suite provisioned, directly. No API or screen sets a tenant's status yet (RPT-C-19), and the runtime role may
 * no longer write `tenancy.tenants` at all (RPT-C-17, migration 0138), so `sqlFixture` cannot: this runs as the pool's own login, the
 * database's owner. It takes no SQL, only the tenant, so nothing past the one statement below can run with that login; and it refuses
 * a tenant whose slug is not `rg-…`, in the statement itself.
 */
export async function suspendTenantDirectly(reason: string, tenantId: string): Promise<void> {
  if (reason.trim().length < 10) throw new Error('suspendTenantDirectly needs a reason naming the missing route');
  const client = await writePool().connect();
  try {
    await client.query('BEGIN');
    const { rows: dbRows } = await client.query<{ db: string }>('SELECT current_database() AS db');
    if (dbRows[0]?.db !== DB_NAME) throw new Error(`refusing: fixture pool is on "${String(dbRows[0]?.db)}"`);
    const done = await client.query(`UPDATE tenancy.tenants SET status = 'suspended' WHERE id = $1 AND slug LIKE 'rg-%'`, [tenantId]);
    if (done.rowCount !== 1) throw new Error(`suspendTenantDirectly: no tenant ${tenantId} the suite provisioned (rg-…) in ${DB_NAME}`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Hold a row lock while `during` runs, then let it go — for a test that must
 * make two requests read the same state before either commits, without
 * depending on how the scheduler happens to interleave them.
 *
 * `lock` must be a `SELECT … FOR UPDATE` (or `FOR NO KEY UPDATE`). It runs on
 * the fixture pool under exactly `sqlFixture`'s fence — as `app_runtime`, with
 * the tenant set, refused for a tenant the suite did not provision — inside a
 * transaction that is ROLLED BACK when `during` settles, so nothing is ever
 * written through it. `during` gets the holder's backend pid, which
 * `blockedBehind` counts against.
 */
export async function whileHolding<T>(
  reason: string,
  tenantId: string,
  lock: string,
  params: readonly unknown[],
  during: (holderPid: number) => Promise<T>,
): Promise<T> {
  if (reason.trim().length < 10) throw new Error('whileHolding needs a reason naming the race it fences');
  if (!/^\s*select\b[\s\S]*\bfor\s+(no\s+key\s+)?update\b/i.test(lock)) throw new Error('whileHolding takes a SELECT … FOR UPDATE, nothing else');
  const owner = await db.maybe(`SELECT slug FROM tenancy.tenants WHERE id = $1`, [tenantId]);
  if (owner === undefined) throw new Error(`whileHolding: no tenant ${tenantId} in ${DB_NAME}`);
  if (!String(owner['slug']).startsWith('rg-')) {
    throw new Error(`whileHolding refuses tenant "${String(owner['slug'])}": only tenants the suite provisioned (rg-…)`);
  }
  const client = await writePool().connect();
  try {
    await client.query('BEGIN');
    const { rows: dbRows } = await client.query<{ db: string; pid: number }>('SELECT current_database() AS db, pg_backend_pid() AS pid');
    if (dbRows[0]?.db !== DB_NAME) throw new Error(`refusing: fixture pool is on "${String(dbRows[0]?.db)}"`);
    await client.query('SET LOCAL ROLE app_runtime');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const { rows } = await client.query({ name: named(lock), text: lock, values: [tenantId, ...params] });
    if (rows.length === 0) throw new Error('whileHolding: the lock statement matched no row, so it holds nothing');
    return await during(Number(dbRows[0].pid));
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/**
 * How many backends are waiting behind `holderPid`, directly or behind one
 * that is (`pg_blocking_pids`, followed transitively). Poll it until the
 * requests a test fired are all queued behind the lock it holds.
 */
export async function blockedBehind(holderPid: number): Promise<number> {
  const row = await db.one(
    `WITH RECURSIVE waiting(pid) AS (
       SELECT a.pid FROM pg_stat_activity a WHERE $1::int = ANY (pg_blocking_pids(a.pid))
       UNION
       SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY (pg_blocking_pids(a.pid))
     )
     SELECT count(*)::int AS n FROM waiting`,
    [holderPid],
  );
  return Number(row['n']);
}

export async function closeDb(): Promise<void> {
  const opened = reader;
  const w = writer;
  reader = null;
  writer = null;
  if (opened !== null) await (await opened).end();
  if (w !== null) await w.end();
}
