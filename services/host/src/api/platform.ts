import { createHash } from 'node:crypto';
import { Hono, type Context } from 'hono';
import type pg from 'pg';
import { z } from 'zod';
import {
  disableLoginInput, setTenantPlanInput, HTTP_STATUS, type TenantExportResponse } from '@cog/contracts';
import { RateLimited, readPage, todayInIndia, type Logger, type ObjectStore, SAFE_MESSAGES, credentialOf, requestIdFor } from '@cog/service-kit';
import { getExport, keepExportAnswer, keyedExport, requestExport, type ExportQueue, type ExportRow } from '@cog/worker';
import { KEY_FORMAT } from '../idempotency.js';
import {
  listProvisioningEvents,
  listTenants,
  setTenantPlan,
  provisionTenant,
  seedTenantModules,
  resolvePlatformPrincipal,
  ProvisioningRefused,
} from '@cog/tenancy';
import { assignRoles, closeSessionsOf, oneChangeToPeopleAtATime, principalsHoldingAction, seedDefaultRoles } from '@cog/identity';
import { insertAuditRecord, notify, seedDefaultChains } from '@cog/workflow';
import { seedCostingPolicy } from '@cog/procurement';
import { rateLimited, requestAddress, signInAttempt, type SignInLimits } from '../rate-limit.js';

/**
 * `/platform/v1` — the back office, outside every tenant.
 *
 * **Deliberately NOT behind `tenantMiddleware`**, and that is the whole design.
 * A platform principal belongs to no tenant, so there is no context to set; and
 * because there is none, every tenant-scoped policy in the database denies this
 * connection by construction. A platform account cannot read a tenant's data by
 * accident, because the mechanism that would let it — a tenant id in the
 * session — is never set.
 *
 * The third tenantless prefix, and each has a stated reason: `/healthz` touches
 * no dependency, `/connector/v1` resolves a tenant from a per-tenant key inside
 * its own handlers, and this one has no tenant at all.
 *
 * **Provisioning is the highest-privilege operation in the product.** It
 * creates a tenant and its first administrator, so a flaw here yields somebody
 * else's data rather than merely one's own. Three things follow:
 *
 *   - the caller is resolved through `tenancy.resolve_platform_principal`, a
 *     SECURITY DEFINER function over a table `app_runtime` has no grant on —
 *     the same shape as the tenant bootstrap, not a second mechanism;
 *   - every attempt is recorded, refused ones included, by the function itself
 *     rather than by this file, so a refusal cannot go unlogged;
 *   - a simple per-process rate limit, because an unauthenticated-adjacent
 *     endpoint that creates organisations is worth slowing down even when the
 *     credential check holds.
 *
 * Impersonation (M6's other half) is **not built**. It needs an audit trail
 * that carries the impersonator alongside the impersonated principal on every
 * action, a time box, and a refusal on any route that writes money. Half of it
 * — a way to assume a tenant context without the record — is worse than none.
 */

const provisionInput = z.object({
  slug: z
    .string()
    .min(2)
    .max(40)
    .regex(/^[a-z][a-z0-9-]*$/, 'lower case letters, digits and hyphens, starting with a letter'),
  legalName: z.string().min(1).max(200),
  /** Where this tenant's invitation links point. Per-tenant so no invite URL is ever a constant. */
  appOrigin: z.url().max(300),
  adminEmail: z.email().max(320).toLowerCase(),
  adminExternalId: z.string().min(1).max(320),
});

/**
 * The narrow slice of a pg client `services/tenancy` needs, as a generic
 * method rather than a fixed row type — `TxLike` there is structural, and a
 * non-generic `query` does not satisfy it.
 */
/** The pool as a transaction-shaped reader: each statement on a connection of its own, with no tenant set. */
function statementsOn(pool: pg.Pool): ReturnType<typeof txFor> {
  return {
    async query<R extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]> {
      const result = await pool.query<R>(sql, params === undefined ? [] : [...params]);
      return result.rows;
    },
  };
}

function txFor(client: pg.PoolClient): {
  query<R extends Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<R[]>;
} {
  return {
    async query<R extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const result = await client.query(sql, params as unknown[]);
      return result.rows as R[];
    },
  };
}

/** What the middleware puts on the context, typed so `c.get` is not `unknown`. */
type PlatformVariables = {
  platformPrincipal: string;
  platformAddress: string;
  platformClient: pg.PoolClient;
};

export interface PlatformOptions {
  readonly pool: pg.Pool;
  /** Where a failure whose cause the caller is not told is logged (RPT-D-13). */
  readonly logger?: Logger | undefined;
  /**
   * Where a tenant export's job goes, and where its zip is read from (later-list
   * item 12). Absent: an export asked for is refused with 503, naming why.
   */
  readonly exports?: ExportQueue | undefined;
  readonly storage?: ObjectStore | undefined;
  /** Verifies the credential, exactly as the tenant path does. */
  readonly verify: (request: Request) => Promise<{ externalId: string; email?: string } | null>;
  /** The same sign-in limits as a tenant's (CF-RG-02). Absent, nothing is counted. */
  readonly signIn?: SignInLimits | undefined;
  /**
   * Provisioning attempts allowed per minute, per process. Default 10.
   *
   * A setting rather than a constant because the right number depends on the
   * deployment — a back office onboarding a batch of customers is doing the
   * thing this bounds, on purpose. The isolation suite raises it because it
   * provisions a tenant per scenario and was tripping the ceiling as a side
   * effect of having more scenarios, which is a test failure that says nothing
   * about the product.
   *
   * **The control is not bypassable, only tunable.** There is no value that
   * turns it off, the floor is 1, and a test asserts it still fires at
   * whatever it is set to.
   */
  readonly provisionAttemptLimit?: number | undefined;
}

function requestId(c: Context): string {
  // the server's own id, the one the answer carries, never the caller's (RPT-C-22, CF-RG-48)
  return requestIdFor(c);
}

function refuse(c: Context, message: string): Response {
  return c.json(
    { code: 'FORBIDDEN' as const, message, requestId: requestId(c) },
    HTTP_STATUS.FORBIDDEN as 403,
  );
}

/** Nobody identified: no credential, or one that is nobody's (CF-RG-47). */
function unidentified(c: Context, credential: 'absent' | 'invalid'): Response {
  const code = credential === 'absent' ? ('AUTH_REQUIRED' as const) : ('AUTH_INVALID' as const);
  // as the tenant door says it (tenant-middleware.ts): a 401 names the scheme
  c.header('WWW-Authenticate', credential === 'invalid' ? 'Bearer error="invalid_token"' : 'Bearer');
  return c.json({ code, message: SAFE_MESSAGES[code], requestId: requestId(c) }, HTTP_STATUS[code] as 401);
}

function noSuchOrganisation(c: Context): Response {
  return c.json(
    { code: 'NOT_FOUND' as const, message: 'no such organisation or export', requestId: requestId(c) },
    HTTP_STATUS.NOT_FOUND as 404,
  );
}

function unavailable(c: Context, message: string): Response {
  return c.json(
    { code: 'DEPENDENCY_UNAVAILABLE' as const, message, requestId: requestId(c) },
    HTTP_STATUS.DEPENDENCY_UNAVAILABLE as 503,
  );
}

/**
 * An export as the console shows it, with a link to its zip. The file is named for the firm and the day in India it was
 * made, `<slug>-export-<YYYY-MM-DD>.zip`, so a downloads folder says whose data it is and from when (O-13).
 */
function exportView(row: ExportRow, storage: ObjectStore | null, slug: string): TenantExportResponse {
  const ready = storage !== null && row.state === 'exported' && row.objectKey !== null;
  const made = todayInIndia(new Date(row.finishedAt ?? row.createdAt));
  return {
    export: {
      id: row.id,
      state: row.state,
      attempts: row.attempts,
      checksum: row.checksum,
      sizeBytes: row.sizeBytes,
      tables: row.tables,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
    },
    download: ready
      ? storage.presignGet({ key: row.objectKey, ttlSeconds: 300, fileName: `${slug}-export-${made}.zip`, contentType: 'application/zip' })
      : null,
  };
}

function platformValidationFailed(c: Context, message: string): Response {
  return c.json(
    { code: 'VALIDATION_FAILED' as const, message, requestId: requestId(c) },
    HTTP_STATUS.VALIDATION_FAILED as 400,
  );
}

/**
 * A per-process ceiling on provisioning attempts.
 *
 * Not a distributed rate limit and not presented as one: it bounds a single
 * process, and a deployment behind several would allow more. It is here because
 * the alternative is nothing at all, and because the operation it slows down is
 * the one that creates organisations. The real control is the credential check
 * above it.
 */
const ATTEMPT_WINDOW_MS = 60_000;
const DEFAULT_ATTEMPT_LIMIT = 10;
const attempts: number[] = [];

function tooManyAttempts(now: number, limit: number): boolean {
  while (attempts.length > 0 && now - (attempts[0] ?? 0) > ATTEMPT_WINDOW_MS) attempts.shift();
  if (attempts.length >= limit) return true;
  attempts.push(now);
  return false;
}

/** The operator's address, for a row on a firm's trail. */
function addressOf(c: Context): { sourceIp?: string } {
  const address = requestAddress.get(c.req.raw);
  return address === undefined ? {} : { sourceIp: address };
}

export function platformRoutes(options: PlatformOptions): Hono<{ Variables: PlatformVariables }> {
  const app = new Hono<{ Variables: PlatformVariables }>();

  // Floor of 1, and no ceiling that disables it. A configurable control that
  // accepts a value meaning "off" is a control somebody switches off.
  const attemptLimit = Math.max(1, options.provisionAttemptLimit ?? DEFAULT_ATTEMPT_LIMIT);

  /**
   * Resolve the caller, on every route.
   *
   * A connection from the pool WITHOUT `withTenant`: there is no tenant to set.
   * That is safe here precisely because it is unsafe everywhere else — a
   * connection with no tenant context reads zero rows from every tenant-scoped
   * table, which is exactly the isolation a platform account should have.
   */
  app.use('*', async (c, next) => {
    const verified = await options.verify(c.req.raw);
    const attempt = signInAttempt(options.signIn, c.req.raw, verified);
    // Over a limit is a 429 with its `Retry-After`; nothing else is expected here.
    const limited = async (step: () => Promise<void>): Promise<Response | null> => {
      try {
        await step();
        return null;
      } catch (error) {
        if (error instanceof RateLimited) return rateLimited(c, 'sign-in', error.retryAfterSeconds);
        throw error;
      }
    };
    const over = await limited(() => attempt.refuseIfOver());
    if (over !== null) return over;
    // nobody identified is 401, as at a tenant's door (CF-RG-47); a tenant's login, identified, is this console's refusal
    if (verified === null) return (await limited(() => attempt.failed())) ?? unidentified(c, credentialOf(c.req.raw));

    // Each statement on a connection of its own, and none held while a failure is
    // charged: the limiter draws on this same pool, so a client held across it
    // would have a burst of made-up credentials wait on each other, and every
    // tenant's requests behind them.
    const principalId = await resolvePlatformPrincipal(statementsOn(options.pool), verified.externalId);
    if (principalId === null) {
      // A failed sign-in is a credential that is nobody's. A tenant's login at
      // the wrong door is refused the same way, and is not charged: it did not
      // fail to sign in, and ten of them would lock that person out of their
      // own organisation.
      const known = await options.pool.query('SELECT 1 FROM identity.resolve_principal($1)', [verified.externalId]);
      if (known.rows.length > 0) return refuse(c, 'This is the platform console.');
      return (await limited(() => attempt.failed())) ?? unidentified(c, 'invalid');
    }

    const client = await options.pool.connect();
    try {
      c.set('platformPrincipal', principalId);
      c.set('platformAddress', verified.email ?? verified.externalId);
      c.set('platformClient', client);
      await next();
    } finally {
      client.release();
    }
  });

  function principalOf(c: Context<{ Variables: PlatformVariables }>): string {
    return c.get('platformPrincipal');
  }

  function txOf(c: Context<{ Variables: PlatformVariables }>): ReturnType<typeof txFor> {
    return txFor(c.get('platformClient'));
  }

  app.get('/whoami', (c) => c.json({ principalId: principalOf(c), kind: 'platform', address: c.get('platformAddress') }));

  app.get('/tenants', async (c) => {
    const page = readPage(c);
    if ('error' in page) return platformValidationFailed(c, page.error);
    return c.json(await listTenants(txOf(c), principalOf(c), page));
  });

  /**
   * Create a tenant and its first administrator.
   *
   * The test that says this works is not "a row was written": it creates a
   * tenant, then authenticates as its first user and reads back an empty
   * project list — proving the tenant exists and is REACHABLE (M6 done-when 1).
   */
  app.post('/tenants', async (c) => {
    if (tooManyAttempts(Date.now(), attemptLimit)) {
      return c.json(
        {
          code: 'CONFLICT' as const,
          message: 'Too many provisioning attempts. Try again shortly.',
          requestId: requestId(c),
        },
        HTTP_STATUS.CONFLICT as 409,
      );
    }

    const parsed = provisionInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          code: 'VALIDATION_FAILED' as const,
          message: parsed.error.issues[0]?.message ?? 'That organisation was not created.',
          requestId: requestId(c),
        },
        HTTP_STATUS.VALIDATION_FAILED as 400,
      );
    }

    // ONE transaction for the whole of it.
    //
    // Provisioning runs without a tenant context — it is the operation that
    // creates the context — and the role model has to be written WITH one. So
    // the tenant id is set LOCAL after the tenant row exists and before the
    // seeding, inside the same transaction, and evaporates at COMMIT.
    //
    // Atomic on purpose. A tenant provisioned without a role model has an
    // administrator entitled to nothing and no screen from which to grant
    // themselves anything — an organisation nobody can use, holding the slug so
    // the retry fails too. Better that it never existed.
    const tx = txOf(c);
    await tx.query('BEGIN');
    let created;
    try {
      // An id that is an address comes back from its provider in lower case (`verify.ts`), and sign-in compares it exactly.
      // An identity provider's opaque id has no `@`, and is left exactly as given.
      const { adminExternalId } = parsed.data;
      created = await provisionTenant(tx, principalOf(c), {
        ...parsed.data,
        adminExternalId: adminExternalId.includes('@') ? adminExternalId.toLowerCase() : adminExternalId,
      });
      await tx.query('SELECT set_config($1, $2, true)', ['app.tenant_id', created.tenantId]);
      await seedDefaultRoles(tx);
      await seedDefaultChains(tx);
      await seedCostingPolicy(tx);
      await seedTenantModules(tx, created.tenantId);
      // The first administrator holds `admin`, or the organisation is
      // unusable: `provision_tenant` inserts the principal with the column
      // default — an EMPTY role array — so without this they are entitled to
      // nothing, including the settings screen that grants entitlements.
      await assignRoles(tx, created.principalId, ['admin']);
      await tx.query('COMMIT');
    } catch (error) {
      // A REFUSAL is not a failure, and must not roll back.
      //
      // `tenancy.provision_tenant` records every attempt including the refused
      // ones, and it goes to some trouble to do so — an inner EXCEPTION
      // subtransaction, so the audit row survives the refusal that produced it.
      // Rolling back here would undo exactly the record that design exists to
      // keep. So a refusal commits what was written (the audit row, and
      // nothing else) and is then re-thrown to become a 409.
      await tx.query(error instanceof ProvisioningRefused ? 'COMMIT' : 'ROLLBACK');
      throw error;
    }

    return c.json({ ...created, slug: parsed.data.slug }, 201);
  });

  /**
   * Give an EXISTING organisation the role model it never got.
   *
   * Provisioning seeds roles, chains and the costing policy in the same
   * transaction that creates the tenant. Every organisation created before
   * those existed has none of them — and there was no way to fix that, from
   * anywhere. Found by seeding a compose database whose two tenants were
   * provisioned on 2026-09-03, before migration 0024:
   *
   *     slug                 roles=0  chains=0  costing=0
   *
   * The consequence is not cosmetic. `loadEntitlements` returns nothing, so
   * every approval refuses, the settings screen that would grant a role is
   * itself behind `manage_settings`, and the organisation cannot be repaired
   * from inside itself. It is bricked, quietly, and it looks like an approval
   * bug rather than a missing seed.
   *
   * Idempotent, and that is load-bearing rather than a nicety: all four
   * seeders refuse to overwrite. Roles: a role that exists is left whole, its
   * grants included, so the repair adds only a missing role and never hands a
   * saved one back a grant its administrator removed. Chains: skipped while the
   * tenant has an active one. Costing policy and modules: one row per key, `ON
   * CONFLICT DO NOTHING`. So running this against a healthy tenant is a no-op
   * and running it twice is the same as running it once. It therefore needs no "has it run?" flag, which is the
   * usual way a backfill acquires a second source of truth.
   *
   * It does NOT assign a role to anybody. Handing an existing principal `admin`
   * from the platform console would be a privilege grant made by whoever ran a
   * repair, and that is a decision for the organisation. This restores the
   * vocabulary; somebody inside still has to be given a role.
   */
  app.post('/tenants/:tenantId/role-model', async (c) => {
    const tenantId = c.req.param('tenantId');
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) {
      return c.json(
        { code: 'VALIDATION_FAILED' as const, message: 'tenantId must be a uuid', requestId: requestId(c) },
        HTTP_STATUS.VALIDATION_FAILED as 422,
      );
    }

    const tx = txOf(c);
    await tx.query('BEGIN');
    try {
      // The tenant must exist, resolved through `tenancy.list_tenants` rather
      // than by selecting the table.
      //
      // Two reasons, and the second is the one that bites. `tenancy.tenants`
      // carries the same RESTRICTIVE policy as everything else, and the
      // platform console runs with NO tenant context — it is the surface that
      // exists above tenancies — so a direct SELECT returns zero rows for a
      // tenant that plainly exists, and this route answered 404 for both of
      // them. The SECURITY DEFINER function is the authorised path, and it
      // takes the platform principal, so existence and permission are one
      // question rather than two.
      const found = await tx.query<{ id: string }>(
        'SELECT id FROM tenancy.list_tenants($1) WHERE id = $2',
        [principalOf(c), tenantId],
      );
      if (found[0] === undefined) {
        await tx.query('ROLLBACK');
        return c.json(
          { code: 'NOT_FOUND' as const, message: 'no such organisation', requestId: requestId(c) },
          HTTP_STATUS.NOT_FOUND as 404,
        );
      }

      await tx.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
      const vocabulary = async (): Promise<{ roles: number; chains: number }> => {
        const [n] = await tx.query<{ roles: number; chains: number }>(
          `SELECT (SELECT count(*)::int FROM identity.role_catalog) AS roles,
                  (SELECT count(*)::int FROM workflow.approval_chains WHERE is_active) AS chains`,
        );
        return { roles: n?.roles ?? 0, chains: n?.chains ?? 0 };
      };
      const had = await vocabulary();
      await seedDefaultRoles(tx);
      await seedDefaultChains(tx);
      await seedCostingPolicy(tx);
      await seedTenantModules(tx, tenantId);
      // the firm sees that the platform changed its roles (RPT-E-3): on its trail, in this transaction
      const id = requestId(c);
      c.header('x-request-id', id);
      await insertAuditRecord(tx, {
        tenantId,
        actorId: principalOf(c),
        actorKind: 'system',
        impersonatedBy: principalOf(c),
        action: 'tenant.role_model_applied',
        entityType: 'tenant',
        entityId: tenantId,
        before: had,
        after: await vocabulary(),
        requestId: id,
        ...addressOf(c),
      });

      const counts = await tx.query<{ roles: string; chains: string }>(
        `SELECT (SELECT count(*)::text FROM identity.role_catalog)  AS roles,
                (SELECT count(*)::text FROM workflow.approval_chains WHERE is_active) AS chains`,
      );
      await tx.query('COMMIT');
      return c.json({
        tenantId,
        roles: Number(counts[0]?.roles ?? 0),
        chains: Number(counts[0]?.chains ?? 0),
      });
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    }
  });

  /** The plan label an operator keeps for an organisation. Not a price; nothing gates on it. */
  app.put('/tenants/:tenantId/plan', async (c) => {
    const tenantId = c.req.param('tenantId');
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) {
      return c.json(
        { code: 'NOT_FOUND' as const, message: 'no such organisation', requestId: requestId(c) },
        HTTP_STATUS.NOT_FOUND as 404,
      );
    }
    const parsed = setTenantPlanInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return platformValidationFailed(c, 'plan must be up to 40 characters, or null');
    const tx = txOf(c);
    await tx.query('BEGIN');
    try {
      const [was] = await tx.query<{ plan: string | null }>('SELECT plan FROM tenancy.list_tenants($1) WHERE id = $2', [principalOf(c), tenantId]);
      const found = was !== undefined && (await setTenantPlan(tx, principalOf(c), tenantId, parsed.data.plan));
      if (!found) {
        await tx.query('ROLLBACK');
        return c.json(
          { code: 'NOT_FOUND' as const, message: 'no such organisation', requestId: requestId(c) },
          HTTP_STATUS.NOT_FOUND as 404,
        );
      }
      // on the firm's trail, by the operator, in the change's own transaction (RPT-E-3)
      await tx.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
      const id = requestId(c);
      c.header('x-request-id', id);
      await insertAuditRecord(tx, {
        tenantId,
        actorId: principalOf(c),
        actorKind: 'system',
        impersonatedBy: principalOf(c),
        action: 'tenant.plan_changed',
        entityType: 'tenant',
        entityId: tenantId,
        before: { plan: was.plan },
        after: { plan: (await tx.query<{ plan: string | null }>('SELECT plan FROM tenancy.list_tenants($1) WHERE id = $2', [principalOf(c), tenantId]))[0]?.plan ?? null },
        requestId: id,
        ...addressOf(c),
      });
      await tx.query('COMMIT');
      return c.json({ ok: true as const });
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    }
  });

  /**
   * Keep one login of an organisation out, at its request (RPT-C-4).
   *
   * The way out of the one thing a firm cannot do for itself: nobody below a power over payments may disable its holder
   * (`people.ts`), or a manager could clear the way to being its next holder, so when that holder is the one who has
   * left, the firm asks the operator. It then has nobody above its managers, and appoints the next holder itself, on its
   * trail. Its own trail says who did this, written in the same transaction; the firm asked, so nobody's inbox has to.
   */
  app.post('/tenants/:tenantId/logins/disable', async (c) => {
    const tenantId = c.req.param('tenantId');
    if (!z.uuid().safeParse(tenantId).success) return noSuchOrganisation(c);
    const parsed = disableLoginInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return platformValidationFailed(c, 'give the address of the login to disable');
    const tx = txOf(c);
    await tx.query('BEGIN');
    try {
      const found = await tx.query<{ id: string }>('SELECT id FROM tenancy.list_tenants($1) WHERE id = $2', [principalOf(c), tenantId]);
      if (found[0] === undefined) {
        await tx.query('ROLLBACK');
        return noSuchOrganisation(c);
      }
      await tx.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
      await oneChangeToPeopleAtATime(tx);
      const matching = await tx.query<{ id: string; external_id: string; roles: string[] }>(
        `SELECT id, external_id, roles FROM identity.principals
          WHERE lower(email) = $1 AND kind IN ('staff', 'vendor', 'client') AND disabled_at IS NULL`,
        [parsed.data.email],
      );
      const [person] = matching;
      if (person === undefined) {
        await tx.query('ROLLBACK');
        return c.json(
          { code: 'NOT_FOUND' as const, message: 'No active login with that address in this organisation.', requestId: requestId(c) },
          HTTP_STATUS.NOT_FOUND as 404,
        );
      }
      // Addresses are stored in lower case now, and a row from before that could differ only by its capitals: this is
      // nobody's to guess, and disabling both would leave one with no trail.
      if (matching.length > 1) {
        await tx.query('ROLLBACK');
        return platformValidationFailed(c, 'Two logins in this organisation differ only by capitals, so this cannot say which is meant.');
      }
      // The firm's way back from a mistake here is a manager's Enable, and its way forward is a manager's invitation. With
      // no manager left it has neither (Decisions for the owner).
      const managers = await principalsHoldingAction(tx, 'manage_users');
      if (managers.length === 1 && managers[0] === person.id) {
        await tx.query('ROLLBACK');
        return c.json(
          {
            code: 'FORBIDDEN' as const,
            message: 'That is the last login in this organisation that manages people. Nobody could invite or enable anyone afterwards, so it stays as it is.',
            requestId: requestId(c),
          },
          HTTP_STATUS.FORBIDDEN as 403,
        );
      }
      await tx.query(`UPDATE identity.principals SET disabled_at = now() WHERE id = $1`, [person.id]);
      await closeSessionsOf(tx, person.external_id);
      const id = requestId(c);
      c.header('x-request-id', id);
      await insertAuditRecord(tx, {
        tenantId,
        actorId: principalOf(c),
        actorKind: 'system',
        impersonatedBy: principalOf(c),
        action: 'person.disabled_by_operator',
        entityType: 'principal',
        entityId: person.id,
        after: { email: parsed.data.email, roles: person.roles },
        requestId: id,
        ...addressOf(c),
      });
      await tx.query('COMMIT');
      return c.json({ ok: true as const });
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    }
  });

  /**
   * One organisation's export (later-list item 12, the export half).
   *
   * The only route here that sets a tenant, and it sets exactly the one asked
   * for, after `tenancy.list_tenants` has said it exists and this principal may
   * see it — the same check the role-model route makes. The export row and its
   * job are written in that one transaction; the worker then reads every table
   * with that tenant set, so the policy pair decides what is in the zip. The
   * row, with the platform principal who asked, stays in the tenant's own data.
   */
  app.post('/tenants/:tenantId/exports', async (c) => {
    const tenantId = c.req.param('tenantId');
    if (!z.uuid().safeParse(tenantId).success) return noSuchOrganisation(c);
    if (options.exports === undefined) return unavailable(c, 'tenant export is not configured on this server');
    // An Idempotency-Key makes the same request one export, as every keyed create is (RPT-F-5). Kept on the export row
    // (migration 0159): this surface is outside the tenant transaction the API's middleware writes keys in, and the operator
    // is no tenant's principal
    const key = c.req.header('idempotency-key');
    if (key !== undefined && !KEY_FORMAT.test(key)) {
      return c.json(
        { code: 'VALIDATION_FAILED', message: 'Idempotency-Key must be 8 to 100 letters, digits, dots, colons, dashes or underscores.', requestId: requestId(c) },
        400,
      );
    }
    const requestHash = key === undefined ? null : createHash('sha256').update(`POST\n${c.req.path}\n${await c.req.text()}`, 'utf8').digest('hex');
    const tx = txOf(c);
    await tx.query('BEGIN');
    try {
      const found = await tx.query<{ id: string; slug: string }>('SELECT id, slug FROM tenancy.list_tenants($1) WHERE id = $2', [principalOf(c), tenantId]);
      const organisation = found[0];
      if (organisation === undefined) {
        await tx.query('ROLLBACK');
        return noSuchOrganisation(c);
      }
      await tx.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
      if (key !== undefined && requestHash !== null) {
        // one at a time per key: the second of two at once finds the first's row, committed, or waits for it
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`platform-export:${tenantId}:${principalOf(c)}:${key}`]);
        const prior = await keyedExport(tx, principalOf(c), key);
        if (prior !== null) {
          await tx.query('ROLLBACK');
          if (prior.requestHash !== requestHash) {
            return c.json(
              { code: 'VALIDATION_FAILED', message: 'This Idempotency-Key was used for a different request. Use a new key for a new request.', requestId: requestId(c) },
              422,
            );
          }
          if (prior.responseBody === null) {
            return c.json({ code: 'CONFLICT', message: 'A request with this Idempotency-Key is still being processed. Try again shortly.', requestId: requestId(c) }, 409);
          }
          c.header('Idempotent-Replayed', 'true');
          return c.body(prior.responseBody, 202, { 'content-type': 'application/json' });
        }
      }
      const row = await requestExport(tx, tenantId, principalOf(c), key === undefined || requestHash === null ? undefined : { key, requestHash });
      try {
        await options.exports.enqueue(tx, { tenantId, exportId: row.id });
      } catch (err) {
        await tx.query('ROLLBACK');
        // what the queue said is the log's, not the caller's (RPT-D-13)
        options.logger?.warn({ err }, 'a tenant export could not be queued');
        return unavailable(c, 'tenant export is not available');
      }
      // the organisation sees that it happened (RPT-C-18): on its own trail, and in the inbox of whoever runs its settings,
      // in the transaction that records the export, so neither can be missing from an export that happened
      const id = requestId(c);
      c.header('x-request-id', id);
      await insertAuditRecord(tx, {
        tenantId,
        actorId: principalOf(c),
        actorKind: 'system',
        // the operator acted on this firm's data from outside it: the trail names who, and that it was not the firm
        impersonatedBy: principalOf(c),
        action: 'tenant_export.requested',
        entityType: 'tenant_export',
        entityId: row.id,
        after: { state: row.state },
        requestId: id,
        ...addressOf(c),
      });
      for (const recipientId of await principalsHoldingAction(tx, 'manage_settings')) {
        await notify(tx, tenantId, {
          recipientId,
          actorId: null,
          kind: 'data_exported',
          summary: 'The platform operator is exporting your organisation’s data.',
          entityType: 'tenant_export',
          entityId: row.id,
        });
      }
      // the answer, as text: the keyed request's is kept and replayed as it was, byte for byte
      const answer = JSON.stringify(exportView(row, null, organisation.slug));
      if (key !== undefined) await keepExportAnswer(tx, row.id, answer);
      await tx.query('COMMIT');
      return c.body(answer, 202, { 'content-type': 'application/json' });
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    }
  });

  app.get('/tenants/:tenantId/exports/:exportId', async (c) => {
    const tenantId = c.req.param('tenantId');
    const exportId = c.req.param('exportId');
    if (!z.uuid().safeParse(tenantId).success || !z.uuid().safeParse(exportId).success) return noSuchOrganisation(c);
    const tx = txOf(c);
    await tx.query('BEGIN');
    try {
      const found = await tx.query<{ id: string; slug: string }>('SELECT id, slug FROM tenancy.list_tenants($1) WHERE id = $2', [principalOf(c), tenantId]);
      const organisation = found[0];
      let row: ExportRow | null = null;
      if (organisation !== undefined) {
        await tx.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
        row = await getExport(tx, exportId);
        // the link to the firm's data is on its trail, by the operator who took it (RPT-E-3), in the read's transaction
        if (row !== null && row.state === 'exported') {
          const id = requestId(c);
          c.header('x-request-id', id);
          await insertAuditRecord(tx, {
            tenantId,
            actorId: principalOf(c),
            actorKind: 'system',
            impersonatedBy: principalOf(c),
            action: 'tenant_export.fetched',
            entityType: 'tenant_export',
            entityId: row.id,
            after: { state: row.state },
            requestId: id,
            ...addressOf(c),
          });
        }
      }
      await tx.query('COMMIT');
      if (row === null || organisation === undefined) return noSuchOrganisation(c);
      return c.json(exportView(row, options.storage ?? null, organisation.slug));
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    }
  });

  app.get('/provisioning-events', async (c) => {
    const page = readPage(c);
    if ('error' in page) return platformValidationFailed(c, page.error);
    return c.json(await listProvisioningEvents(txOf(c), principalOf(c), page));
  });

  app.onError((error, c) => {
    if (error instanceof ProvisioningRefused) {
      return c.json(
        { code: 'CONFLICT' as const, message: error.message, requestId: requestId(c) },
        HTTP_STATUS.CONFLICT as 409,
      );
    }
    throw error;
  });

  return app;
}
