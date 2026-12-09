// The app, configured from the process environment.
//
// Two things start it: `index.ts`, which owns a port (containers, local
// development), and `server.mjs` at the package root, which Vercel imports and
// serves itself. Both call this, so they read the same variables the same way —
// a second copy of this wiring is where the two would drift.

import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import pg from 'pg';
import {
  assertRuntimeRoleIsSafe,
  createLogger,
  databaseTlsFromEnv,
  objectStoreFromEnv,
  systemContext,
  TenantContextError,
  tracingFromEnv,
  type Logger,
  type Tracing,
  withTenant,
} from '@cog/service-kit';
import type { TenantId } from '@cog/contracts';
import { createVoucherQueue, environmentFrom, type TenantRunner } from '@cog/finance';
import { hashConnectorKey, prefixOf } from '@cog/tenancy';
import { pgBossQueues } from '@cog/worker';
import { createApp, type AppOptions, type RuntimeRoleGate } from './app.js';
import { createPrincipalResolver } from './principal-resolver.js';
import { postgresRateLimiter, rateLimitsFromEnv, requestAddress } from './rate-limit.js';
import { withSessions } from './api/session.js';
import { chooseVerify, platformConsoleOn, portalOrigin } from './verify.js';

/**
 * How the pool connects. TLS is `databaseTlsFromEnv`'s, and its rule is written there (RPT-E-4): with `DATABASE_CA_CERT`
 * set, TLS with the certificate and the host name checked; required in production and for a database not on this
 * machine; and a URL carrying any TLS setting pg reads, or one the rule cannot read, refused.
 */
export function poolConfigFromEnv(env: NodeJS.ProcessEnv): pg.PoolConfig {
  const ssl = databaseTlsFromEnv(env);
  return {
    connectionString: env['DATABASE_URL'] ?? '',
    // Small on purpose. PgBouncer is the multiplexer; a large per-process pool
    // just moves the queue and exhausts Postgres's connection limit.
    max: Number(env['PG_POOL_MAX'] ?? 10),
    // A full pool answers rather than queues without end: a request that cannot get a connection is refused (503), and
    // the requests behind it are not left waiting on it (RPT-D-1).
    connectionTimeoutMillis: Number(env['PG_CONNECT_TIMEOUT_MS'] ?? 10_000),
    ...(ssl === undefined ? {} : { ssl }),
  };
}

/**
 * Keeps the process up when an idle pooled connection drops.
 *
 * pg.Pool emits `'error'` when a client sitting idle in the pool loses its
 * connection: PgBouncer restarting, or a managed pooler (Supabase's) closing
 * it. With no listener Node throws the event and the process exits. That
 * happened on 2026-09-27, when the gate stopped pgbouncer under a running API.
 * The pool has already dropped that client, and the next query opens a new
 * connection, so logging it is all the handling there is.
 *
 * The error is logged as the logger makes every error safe (RPT-E-5). The
 * listener's second argument is the pg client, whose connection parameters
 * hold the password; it is never logged.
 */
export function logIdleConnectionErrors(pool: pg.Pool, logger: Logger): void {
  pool.on('error', (err) => {
    logger.error({ err }, 'an idle database connection dropped; the pool opens a new one on the next query');
  });
}

/**
 * Is the pool's role the safe runtime role (`assertRuntimeRoleIsSafe`)? Asked at start (RPT-C-29). A superuser, a BYPASSRLS
 * role or any other role than `app_runtime` switches every tenant policy off while the API keeps answering, so it is logged
 * and the process exits; a tenant request that arrives before the answer waits for it (`runtimeRoleGate`). A database not yet
 * reachable is asked again: the API starts without one, and says so on `/readyz`, as before.
 */
function guardRuntimeRole(pool: pg.Pool, logger: Logger): RuntimeRoleGate {
  let state: 'safe' | 'unsafe' | 'unknown' = 'unknown';
  let asking: Promise<void> = Promise.resolve();
  const ask = (): void => {
    asking = assertRuntimeRoleIsSafe(pool).then(
      () => {
        state = 'safe';
      },
      (err: unknown) => {
        if (err instanceof TenantContextError) {
          state = 'unsafe';
          logger.fatal({ err }, 'refusing to serve: the database role is not the safe runtime role (RPT-C-29)');
          // after the log line has gone out
          setTimeout(() => process.exit(1), 100);
          return;
        }
        // not reached yet: ask again shortly
        setTimeout(ask, 2_000).unref();
      },
    );
  };
  ask();
  return { state: () => state, settled: () => asking };
}

/**
 * The Tally connector's surface (`/connector/v1`), mounted in every build (RPT-A-3): it was mounted only when a caller
 * supplied it, and nothing did, so no connector could reach a deployed API. A connector presents a key and no tenant; the key
 * resolves to its tenant through `tenancy.resolve_connector_key` (0005), the only way the runtime role reaches a key, and
 * the vouchers it takes are read and settled inside that tenant (`withTenant`). Keys are issued from Settings › Tally.
 *
 * An organisation that is not active (suspended or closed) is refused here as its people are on every tenant route
 * (RPT-C-19): its key is answered as a key not recognised, so its connector neither pulls nor settles a voucher. Asked
 * inside the key's own tenant, where the row's policy lets it be read.
 */
export function connectorFromEnv(pool: pg.Pool, env: NodeJS.ProcessEnv): NonNullable<AppOptions['connector']> {
  const run: TenantRunner = (tenantId, fn) => withTenant(pool, systemContext(tenantId, `connector-${randomUUID()}`), fn);
  return {
    auth: {
      async authenticate(presented) {
        const prefix = prefixOf(presented);
        if (prefix === null) return null;
        const { rows } = await pool.query<{ tenant_id: string; key_id: string }>('SELECT * FROM tenancy.resolve_connector_key($1, $2)', [
          prefix,
          hashConnectorKey(presented),
        ]);
        const row = rows[0];
        if (row === undefined) return null;
        const tenantId = row.tenant_id as TenantId;
        const active = await withTenant(pool, systemContext(tenantId, `connector-${randomUUID()}`), async (tx) => {
          const [tenant] = await tx.query<{ status: string }>('SELECT status FROM tenancy.tenants WHERE id = tenancy.current_tenant_id()');
          return tenant?.status === 'active';
        });
        return active ? { tenantId, keyId: row.key_id } : null;
      },
    },
    queue: createVoucherQueue(run),
    minConnectorVersion: env['CONNECTOR_MIN_VERSION'] ?? '1.0.0',
    leaseSeconds: 300,
  };
}

export function appFromEnv(
  env: NodeJS.ProcessEnv,
  logger: Logger = createLogger(),
  // the caller's, so a stop can flush it (`index.ts`, RPT-D-9); its own otherwise
  tracing: Tracing = tracingFromEnv('cog-api', env),
): Hono {
  // The identity provider's verifier, first: of the refusals a misconfigured process meets at start, the local sign-in
  // in production (`assertNotProduction`) is the one T-SEC-261 holds it to, ahead of TLS to the database (RPT-E-4).
  const provider = chooseVerify(env);
  // The pool lives here and is never exported. `withTenant` in service-kit is the
  // only thing that acquires a connection from it: pg-pool does not roll back on
  // release, so a handler that connects directly can return a client to the pool
  // still inside another tenant's transaction.
  const pool = new pg.Pool(poolConfigFromEnv(env));
  logIdleConnectionErrors(pool, logger);
  // a job is added through `pgboss.enqueue` on the request's own transaction (RPT-C-15): no pool and no pg-boss of its own
  const queues = pgBossQueues();

  // The verifier every route reads: the provider's, or a session this API issued against it (`api/session.ts`).
  const verify = withSessions(provider, pool);
  // Counted in Postgres, so every process shares them (`rate-limit.ts` has the
  // defaults; `RATE_LIMIT_*` overrides one as `<count>/<seconds>`).
  // On a pool of its own: `limitInvitesCreated` runs inside a request's transaction, and a statement on the main pool from
  // there would wait for a connection while holding one, which at a full pool never comes (RPT-D-1).
  const limiterPool = new pg.Pool({ ...poolConfigFromEnv(env), max: 2 });
  logIdleConnectionErrors(limiterPool, logger);
  const limiter = postgresRateLimiter(limiterPool);
  const limits = rateLimitsFromEnv(env);

  return createApp({
    pool,
    logger,
    connector: connectorFromEnv(pool, env),
    runtimeRole: guardRuntimeRole(pool, logger),
    // The S3 settings (`STORAGE_ENV`). Missing ones are not a boot failure: the
    // routes that need storage refuse, naming them, and every other route works.
    storage: objectStoreFromEnv(env),
    // Document renders' jobs, added through the request's own transaction as
    // `app_runtime`; pg-boss is started on the first one (later-list item 13).
    // Its own lookups (the queue's settings) use a pool of their own, one
    // connection: from the request's pool they would wait on the connection
    // the request's transaction holds, and with every connection held, forever.
    renders: queues.renders,
    // A tenant export's job, the same way (later-list item 12).
    exports: queues.exports,
    // Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set (later-list item 9).
    tracer: tracing.tracer,
    rateLimit: { limiter, limits, trustProxy: env['TRUST_PROXY'] === 'on', serverKey: env['WEB_SERVER_KEY'] },
    // Statutory outputs from provisional rows are produced, as drafts, only when
    // STATUTORY_OUTPUTS=draft. Unset, or anything else, refuses them.
    ...(environmentFrom(env['STATUTORY_OUTPUTS']).draftStatutoryOutputs
      ? { statutoryOutputs: 'draft' as const }
      : {}),
    // The back office is mounted only when `PLATFORM_CONSOLE=on`. Absent means
    // `/platform/v1` does not exist on this deployment at all — an unmounted
    // route cannot be misconfigured, and provisioning is the one operation whose
    // flaw yields somebody else's data rather than merely one's own.
    ...(platformConsoleOn(env) ? { platform: { verify } } : {}),
    // The provider's own verifier, not a session. Redemption requires a verified
    // provider identity — the token says which invitation, the credential says
    // who is redeeming it, and that identity is what the new principal
    // authenticates as from then on.
    invite: { verify: provider },
    portalOrigins: { vendor: portalOrigin(env, 'VENDOR_PORTAL_ORIGIN'), client: portalOrigin(env, 'CLIENT_PORTAL_ORIGIN') },
    // A session is exchanged for a credential, never for another session.
    sessions: { verify: provider },
    resolver: createPrincipalResolver({
      pool,
      // Chosen by AUTH_PROVIDER, with no fallback. Unset means every
      // tenant-scoped route answers TENANT_NOT_RESOLVED, which is the correct
      // behaviour for "authentication is not configured" — a permissive default
      // is how a silent fallback becomes an auth bypass.
      verify,
      rateLimit: { limiter, limits, addressOf: (request) => requestAddress.get(request) ?? null },
    }),
  });
}
