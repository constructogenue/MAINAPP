#!/usr/bin/env node
// The local stack's migrating role: a login that is NOT a superuser.
//
//   MIGRATION_ADMIN_URL=postgres://cog:…@postgres:5432/cog node scripts/migrator-bootstrap.mjs
//
// TOOLING-DEFECTS 29: every hosted Postgres this product will run on (Supabase,
// RDS) migrates as a role that is not a superuser, and the local stack
// migrated as `cog`, the image's superuser, which skips the very checks those
// databases make. So a migration could pass every local gate and fail on the
// first hosted database, which is what happened. The compose `migrate` service
// now runs this first, as the superuser, and then migrates as `cog_migrator`.
//
// What this does, every time, idempotently — it is setup, like
// `docker/postgres-init`, and runs no migration:
//
//   - `cog_migrator`: LOGIN, CREATEROLE, and neither SUPERUSER nor BYPASSRLS,
//     so a migration meets the same refusals a hosted database gives. Roles it
//     creates are granted back to it (`createrole_self_grant`), as a hosted
//     admin role's are, so it can hand objects to them.
//   - `app_jobs`, the role pg-boss runs as (migration 0115), with a login,
//     when JOBS_PASSWORD is set: made here, before the migration that names
//     it, because a login made after the migrations would leave the worker
//     unable to connect on the first start of a new volume.
//   - membership, with ADMIN, of the four roles a migration names —
//     `app_runtime` (made by the init script), `app_migrator` and `app_auth`
//     (made by migration 0001 on a volume that migrated as the superuser), and
//     `app_jobs`.
//   - the database, owned by `cog_migrator`: a migration creates schemas and
//     revokes on `public`, which its owner may do.
//   - on a volume that migrated as the superuser before this existed: every
//     schema, table, sequence, view and function the superuser owns in the
//     service schemas and `migrations`, handed to `cog_migrator`, or the next
//     migration that alters one is refused. Never membership of the superuser
//     role instead — `SET ROLE` to it would make the migrator a superuser.
//
// Local only. The password is a literal like every other in docker-compose.yml;
// a hosted database's migrating role is its provider's, and needs none of this.

import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { pgClientConfig } from './database-tls.mjs';

export const MIGRATOR = 'cog_migrator';
const SCHEMAS = ['tenancy', 'identity', 'projects', 'procurement', 'finance', 'siteops', 'workflow', 'jobs', 'migrations'];

/**
 * @param {pg.Client} admin  connected as a superuser, to the database to prepare
 * @param {string} password
 * @param {string} [jobsPassword]  the local login for `app_jobs`; none, and that role is left alone
 */
export async function bootstrapMigrator(admin, password, jobsPassword) {
  const {
    rows: [me],
  } = await admin.query('SELECT rolsuper, current_user AS name FROM pg_roles WHERE rolname = current_user');
  if (me?.rolsuper !== true) throw new Error('migrator-bootstrap: MIGRATION_ADMIN_URL must connect as a superuser');

  const exists = (await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [MIGRATOR])).rowCount === 1;
  const role = pg.escapeIdentifier(MIGRATOR);
  if (!exists) await admin.query(`CREATE ROLE ${role} LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS NOCREATEDB`);
  await admin.query(`ALTER ROLE ${role} LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS PASSWORD ${pg.escapeLiteral(password)}`);
  await admin.query(`ALTER ROLE ${role} SET createrole_self_grant = 'set, inherit'`);

  if (jobsPassword !== undefined && jobsPassword !== '') {
    const jobs = pg.escapeIdentifier('app_jobs');
    if ((await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', ['app_jobs'])).rowCount !== 1) {
      await admin.query(`CREATE ROLE ${jobs} NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE`);
    }
    await admin.query(`ALTER ROLE ${jobs} LOGIN PASSWORD ${pg.escapeLiteral(jobsPassword)}`);
  }

  for (const app of ['app_runtime', 'app_migrator', 'app_auth', 'app_jobs']) {
    if ((await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [app])).rowCount === 1) {
      await admin.query(`GRANT ${pg.escapeIdentifier(app)} TO ${role} WITH ADMIN OPTION, INHERIT TRUE, SET TRUE`);
    }
  }

  const db = (await admin.query('SELECT current_database() AS db')).rows[0].db;
  await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(db)} OWNER TO ${role}`);

  // A volume that migrated as the superuser: hand over what it made.
  const owned = await admin.query(
    `SELECT 'SCHEMA' AS kind, quote_ident(n.nspname) AS name
       FROM pg_namespace n WHERE n.nspname = ANY($1::text[]) AND n.nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
     UNION ALL
     SELECT CASE c.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END,
            quote_ident(n.nspname) || '.' || quote_ident(c.relname)
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1::text[]) AND c.relkind IN ('r', 'p', 'S', 'v', 'm')
        AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype IN ('a', 'i')))
     UNION ALL
     SELECT CASE p.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
            quote_ident(n.nspname) || '.' || quote_ident(p.proname) || '(' || pg_get_function_identity_arguments(p.oid) || ')'
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1::text[]) AND p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)`,
    [SCHEMAS],
  );
  for (const { kind, name } of owned.rows) await admin.query(`ALTER ${kind} ${name} OWNER TO ${role}`);
  return { created: !exists, handedOver: owned.rowCount ?? 0, database: db };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const url = process.env['MIGRATION_ADMIN_URL'];
  const password = process.env['MIGRATOR_PASSWORD'];
  if (!url || !password) {
    console.error('migrator-bootstrap: set MIGRATION_ADMIN_URL (a superuser) and MIGRATOR_PASSWORD. Refusing to guess.');
    process.exit(1);
  }
  // TLS by the rule the services keep (RPT-E-4)
  let config;
  try {
    config = pgClientConfig(process.env, url, 'MIGRATION_ADMIN_URL');
  } catch (err) {
    console.error(`migrator-bootstrap: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const admin = new pg.Client(config);
  await admin.connect();
  try {
    const r = await bootstrapMigrator(admin, password, process.env['JOBS_PASSWORD']);
    console.log(`migrator: ${MIGRATOR} ${r.created ? 'created' : 'ready'} on ${r.database}; ${String(r.handedOver)} objects handed over from the superuser`);
  } finally {
    await admin.end();
  }
}
