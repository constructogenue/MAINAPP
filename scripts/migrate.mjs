#!/usr/bin/env node
// Apply every service's migrations, in global order, once each.
//
// One database, one ordering, one run — so this is a root script invoked
// directly (`pnpm migrate`), not a turbo task fanned out per package. Turbo
// would run it once per workspace member that declared it, which is the wrong
// shape for an operation that is global by definition. `pnpm test:isolation`
// is driven the same way, for the same reason.
//
// Connects with MIGRATION_DATABASE_URL, which points DIRECTLY at Postgres and
// never at PgBouncer (M1/D3). Transaction-mode pooling breaks DDL that needs
// session state, and advisory locks do not survive connection reuse.
//
// AS A NON-SUPERUSER (TOOLING-DEFECTS 29). Seven migrations hand a function or
// a lookup table to `app_auth` (`ALTER … OWNER TO app_auth`), and Postgres
// lets a role that is not a superuser do that only when `app_auth` could
// create the object itself: CREATE on its schema. So when the connecting role
// is not a superuser — Supabase, RDS, and the local stack since 2026-09-27 —
// the runner grants `app_auth` CREATE on `tenancy` and `identity` inside each
// migration's own transaction and revokes it before that transaction commits:
// a migration that fails, or whose connection is cut, rolls both back, so the
// grant never outlives its migration (RPT-D-12). `app_auth` owns functions that
// run with its rights; leaving it able to create objects in those schemas would
// widen what one of them could be made to do. As a superuser nothing is
// granted, because nothing needs to be.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import pg from 'pg';
import { discoverMigrations, planMigrations } from './migration-plan.mjs';
import { pgClientConfig } from './database-tls.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * One runner at a time on a database (RPT-D-12): a session advisory lock, held for the whole run. Two deploys that
 * migrate at once would otherwise both apply the same file, the second failing half-way or, worse, not. Any fixed key
 * serves; this is "cogm". It holds on a direct connection or a session-mode pooler (Supabase's on 5432), never on a
 * transaction-mode one, which hands each statement any server connection: so MIGRATION_DATABASE_URL never goes through
 * PgBouncer.
 */
const RUNNER_LOCK = 0x636f676d;

/**
 * How long a migration's statement waits for a table lock before it gives up (RPT-D-12). An `ALTER TABLE` queued behind
 * a long transaction holds every query that arrives after it behind itself, so a deploy could stop the application for
 * as long as that transaction lasts; failing fast leaves traffic alone, and a rerun resumes.
 */
const DEFAULT_LOCK_TIMEOUT = '10s';

/**
 * A migration's checksum: its text with line endings as git stores them, hashed.
 * @param {string} sql
 * @returns {string}
 */
function checksumOf(sql) {
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** The schemas `app_auth` owns objects in. */
const AUTH_SCHEMAS = ['tenancy', 'identity'];

/**
 * Grant `app_auth` CREATE on those of its schemas that exist yet. A fresh
 * database has none until the first migration makes them, and no `app_auth`
 * until the first migration makes it, so this runs before every migration.
 *
 * @param {pg.Client} client
 */
async function grantAuthCreate(client) {
  const { rows } = await client.query(
    `SELECT n.nspname FROM pg_namespace n
      WHERE n.nspname = ANY($1::text[]) AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_auth')`,
    [AUTH_SCHEMAS],
  );
  for (const { nspname } of rows) await client.query(`GRANT CREATE ON SCHEMA ${pg.escapeIdentifier(nspname)} TO app_auth`);
}

/** @param {pg.Client} client */
async function revokeAuthCreate(client) {
  const { rows } = await client.query(
    `SELECT n.nspname FROM pg_namespace n
      WHERE n.nspname = ANY($1::text[]) AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_auth')`,
    [AUTH_SCHEMAS],
  );
  for (const { nspname } of rows) await client.query(`REVOKE CREATE ON SCHEMA ${pg.escapeIdentifier(nspname)} FROM app_auth`);
}

/**
 * Apply the migrations not yet applied, in order, each in its own transaction.
 *
 * One runner at a time (`RUNNER_LOCK`); a statement that waits on a table lock longer than `lockTimeout` gives up; and a
 * migration already applied whose file has changed since is refused before anything runs, by name: a migration is never
 * edited once applied, and a database that ran the old text would silently differ from one that runs the new (RPT-D-12).
 * A row applied before checksums were kept takes its file's checksum on first sight, and is held to it from then on.
 *
 * The session is left as it was found: its own `lock_timeout` restored, the lock released. A cleanup that fails (the
 * connection gone) is said, and never takes the place of the failure that came before it.
 *
 * @param {pg.Client} client  connected, directly to Postgres
 * @param {ReadonlyArray<{ id: string, path: string }>} migrations  in order
 * @param {(line: string) => void} [log]
 * @param {{ lockTimeout?: string }} [options]
 * @returns {Promise<{ applied: number, superuser: boolean }>}
 */
export async function runMigrations(client, migrations, log = (line) => console.log(line), options = {}) {
  const {
    rows: [who],
  } = await client.query(
    `SELECT rolsuper AS superuser, current_setting('lock_timeout') AS lock_timeout FROM pg_roles WHERE rolname = current_user`,
  );
  const superuser = who?.superuser === true;
  const sessionLockTimeout = String(who?.lock_timeout ?? '0');

  // Before anything is read or made (two first runs would otherwise race to create the table below), and with no
  // lock_timeout: a runner waiting its turn is not a statement to give up on, whatever lock_timeout the role or URL set.
  // (A statement_timeout from there still bounds the wait, as it bounds every migration: that is the operator's.)
  await client.query(`SELECT set_config('lock_timeout', '0', false)`);
  try {
    const {
      rows: [first],
    } = await client.query('SELECT pg_try_advisory_lock($1) AS got', [RUNNER_LOCK]);
    if (first?.got !== true) {
      // who holds it, so a wait on a run whose client vanished (its backend lives on until TCP gives up) can be ended
      const { rows: holders } = await client.query(
        `SELECT a.pid, a.application_name, a.backend_start, a.client_addr
           FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE l.locktype = 'advisory' AND l.granted AND l.objid = $1 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        [RUNNER_LOCK],
      );
      const holder = holders[0];
      log(
        `migrations: another run holds the migration lock; waiting for it to finish` +
          (holder === undefined
            ? ''
            : ` (backend ${String(holder.pid)}, ${String(holder.application_name || 'no application name')}, from ${String(holder.client_addr ?? 'a local socket')}, since ${new Date(holder.backend_start).toISOString()})`),
      );
      await client.query('SELECT pg_advisory_lock($1)', [RUNNER_LOCK]);
    }
  } catch (error) {
    // a wait cancelled (a statement_timeout, the connection gone) leaves the session's own lock_timeout back
    await client.query(`SELECT set_config('lock_timeout', $1, false)`, [sessionLockTimeout]).catch(() => undefined);
    throw error;
  }

  let applied = 0;
  /** @type {unknown} */
  let failure = null;
  try {
    await client.query(`SELECT set_config('lock_timeout', $1, false)`, [options.lockTimeout ?? DEFAULT_LOCK_TIMEOUT]);
    await client.query('CREATE SCHEMA IF NOT EXISTS migrations');
    await client.query(`
      CREATE TABLE IF NOT EXISTS migrations.applied (
        id         text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    // Only where it is missing: even when it adds nothing, ALTER TABLE takes the table's exclusive lock and asks for its
    // owner, and a run with nothing to apply should need neither.
    const {
      rows: [column],
    } = await client.query(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns
                       WHERE table_schema = 'migrations' AND table_name = 'applied' AND column_name = 'checksum') AS present`,
    );
    if (column?.present !== true) await client.query('ALTER TABLE migrations.applied ADD COLUMN checksum text');

    const { rows } = await client.query('SELECT id, checksum FROM migrations.applied');
    /** @type {Map<string, string | null>} */
    const done = new Map(rows.map((r) => [r.id, r.checksum]));

    // every applied file first: an edited one stops the run before any new one is applied
    const texts = new Map(migrations.map(({ id, path }) => [id, readFileSync(path, 'utf8')]));
    for (const { id: file } of migrations) {
      if (!done.has(file)) continue;
      const now = checksumOf(texts.get(file) ?? '');
      const recorded = done.get(file);
      if (recorded === null || recorded === undefined) {
        await client.query('UPDATE migrations.applied SET checksum = $2 WHERE id = $1', [file, now]);
      } else if (recorded !== now) {
        throw new Error(
          `${file} has changed since it was applied. A migration is never edited once applied: put the change in a new one, and restore this file as it was.`,
        );
      }
    }

    for (const { id: file } of migrations) {
      if (done.has(file)) continue;
      const sql = texts.get(file) ?? '';
      await client.query('BEGIN');
      try {
        // inside the migration's transaction: rolled back with it if it fails or its connection is cut
        if (!superuser) await grantAuthCreate(client);
        await client.query(sql);
        if (!superuser) await revokeAuthCreate(client);
        await client.query('INSERT INTO migrations.applied (id, checksum) VALUES ($1, $2)', [file, checksumOf(sql)]);
        await client.query('COMMIT');
        log(`applied ${file}`);
        applied += 1;
      } catch (error) {
        // the file and its cause first: a rollback on a connection that is gone throws too
        log(`FAILED ${file}: ${(/** @type {Error} */ (error)).message}`);
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }
  } catch (error) {
    failure = error;
  }

  // Cleanup, each step on its own: none may hide the failure above, and none may stop the next.
  /** @type {unknown} */
  let cleanupFailure = null;
  /** @param {string} what @param {() => Promise<unknown>} step */
  const cleanup = async (what, step) => {
    try {
      await step();
    } catch (error) {
      log(`migrations: ${what} failed: ${(/** @type {Error} */ (error)).message}`);
      cleanupFailure ??= error;
    }
  };
  await cleanup('restoring lock_timeout', () => client.query(`SELECT set_config('lock_timeout', $1, false)`, [sessionLockTimeout]));
  await cleanup('releasing the migration lock', async () => {
    const {
      rows: [released],
    } = await client.query('SELECT pg_advisory_unlock($1) AS released', [RUNNER_LOCK]);
    // not held by this session at the end: the run went without the lock it claims (a transaction-mode pooler)
    if (released?.released !== true) throw new Error('the migration lock was not held by this session at the end of the run');
  });
  if (failure !== null) throw failure;
  if (cleanupFailure !== null) throw cleanupFailure;

  log(applied === 0 ? 'migrations: already up to date' : `migrations: applied ${applied}`);
  return { applied, superuser };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // Never DATABASE_URL: that goes through PgBouncer, which hands each statement any server connection, so the runner's
  // session lock and lock_timeout would land on one connection and its release on another (RPT-D-12).
  const url = process.env['MIGRATION_DATABASE_URL'];
  if (!url) {
    console.error('MIGRATION_DATABASE_URL is not set. Migrations connect straight to Postgres, never through PgBouncer; refusing to guess.');
    process.exit(1);
  }

  const migrations = planMigrations(discoverMigrations(join(REPO, 'services')));
  // TLS by the rule the services keep (RPT-E-4): the deploy path runs this against the hosted database
  let config;
  try {
    config = pgClientConfig(process.env, url, 'MIGRATION_DATABASE_URL');
  } catch (err) {
    console.error(`migrations: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const client = new pg.Client(config);
  // a connection that ends under the run is said here, and the run's own rejection then carries the cause; without a
  // listener pg's 'error' event would end the process before the run could say which migration it was in
  client.on('error', (err) => console.error(`migrations: the database connection ended: ${err.message}`));
  await client.connect();
  try {
    const { superuser } = await runMigrations(client, migrations);
    if (!superuser) console.log('migrations: ran as a non-superuser; app_auth holds no CREATE on tenancy or identity');
  } finally {
    await client.end();
  }
}
