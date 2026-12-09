import { randomBytes } from 'node:crypto';
import { regressDb } from '../../../scripts/regression-db.mjs';
import { ORIGIN, COOKIE, sessionCookie, sessionFor, type AppName } from '../../routes';

/**
 * Where the regression suite points, and the guards that keep it off shared data.
 *
 * Everything is read from the environment the runner (`scripts/e2e-regression.mjs`)
 * sets, with the compose defaults as the fallback, so a spec can also be run by
 * hand against a stack that is already up on `cog_regress`.
 */

export { ORIGIN, COOKIE, sessionCookie, sessionFor, type AppName };

export const API = process.env['E2E_API_URL'] ?? 'http://localhost:4000';

/** The dead-API copies of each app (`scripts/e2e.mjs` 4b): the app, pointed at a closed port. */
export const DEAD_ORIGIN: Record<AppName, string> = {
  web: process.env['E2E_DEAD_WEB_URL'] ?? 'http://localhost:3100',
  admin: process.env['E2E_DEAD_ADMIN_URL'] ?? 'http://localhost:3101',
  'vendor-portal': process.env['E2E_DEAD_VENDOR_PORTAL_URL'] ?? 'http://localhost:3102',
  'client-portal': process.env['E2E_DEAD_CLIENT_PORTAL_URL'] ?? 'http://localhost:3103',
};

/**
 * The only database the suite may touch — the same rule the runner applies
 * (`scripts/regression-db.mjs`): `cog_regress` or `cog_regress_<suffix>`.
 * Importing this module throws for anything else, `cog` and `cog_e2e` included.
 */
export const DB_NAME = regressDb(process.env['E2E_REGRESS_DB']);

export const DB_URL =
  process.env['E2E_REGRESS_DB_URL'] ??
  `postgres://cog:${process.env['E2E_PG_PASSWORD'] ?? 'cog_local_dev'}@localhost:${process.env['POSTGRES_PORT'] ?? '5432'}/${DB_NAME}`;

/**
 * One tag per run, so every name a test writes is unique across runs of a
 * reused database: `<base> · <testId> · <RUN>`. Seconds plus a random suffix:
 * two runs started in the same minute must not share idempotency keys, names
 * or tenant slugs (a shared idempotency key replays the other run's response).
 */
export const RUN =
  process.env['E2E_REGRESS_RUN'] ??
  `${new Date().toISOString().replace(/\D/g, '').slice(2, 14)}${randomBytes(2).toString('hex')}`;

/** Where the setup project writes the tenant pool for the workers to read. */
export const TENANTS_FILE = process.env['E2E_REGRESS_TENANTS'] ?? 'e2e/regression/.tenants.json';
