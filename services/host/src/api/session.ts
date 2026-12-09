import { Hono, type Context } from 'hono';
import type pg from 'pg';
import { HTTP_STATUS, isSessionToken, type PrincipalKind, type TenantId } from '@cog/contracts';
import { RateLimited, requestIdFor, systemContext, withTenant } from '@cog/service-kit';
import { insertAuditRecord } from '@cog/workflow';
import { closeSession, openSession, sessionExternalId } from '@cog/identity';
import { rateLimited, signInAttempt, type SignInLimits } from '../rate-limit.js';
import { bearerToken, type Verify } from '../verify.js';

/**
 * `/session/v1`: exchanging a verified credential for a session, and ending one.
 *
 * A browser holds what this issues, never the credential (RPT-B-2). An app first
 * offers the credential to the surface it serves, as it always did, so a login
 * of the wrong kind is refused at that app's sign-in; then it asks for a session.
 *
 * Tenantless, for the same reason the sign-in resolver is: nobody is resolved yet,
 * and an operator belongs to no tenant.
 */

export interface SessionRoutesOptions {
  readonly pool: pg.Pool;
  /** The identity provider's verifier, not `withSessions`: a session cannot be exchanged for a newer one. */
  readonly verify: Verify;
  readonly signIn?: SignInLimits | undefined;
  /** The client's address, for the trail a sign-in writes. */
  readonly addressOf?: (request: Request) => string | null;
}

/**
 * A sign-in, on the firm's trail (RPT-E-3): who, and from where, in a transaction of the firm's own, since this route has
 * no tenant until the credential names one. An operator belongs to no firm, and leaves no row on one.
 */
async function recordSignIn(c: Context, pool: pg.Pool, externalId: string, sourceIp: string | null): Promise<void> {
  const { rows } = await pool.query<{ tenant_id: string; principal_id: string }>(
    'SELECT tenant_id::text AS tenant_id, principal_id::text AS principal_id FROM identity.resolve_principal($1)',
    [externalId],
  );
  const who = rows[0];
  if (who === undefined) return;
  const requestId = requestIdFor(c);
  await withTenant(pool, systemContext(who.tenant_id as TenantId, requestId), async (tx) => {
    const [person] = await tx.query<{ kind: PrincipalKind; email: string }>('SELECT kind, email FROM identity.principals WHERE id = $1', [who.principal_id]);
    if (person === undefined) return;
    await insertAuditRecord(tx, {
      tenantId: who.tenant_id,
      actorId: who.principal_id,
      actorKind: person.kind,
      action: 'principal.signed_in',
      entityType: 'principal',
      entityId: who.principal_id,
      after: { email: person.email },
      requestId,
      ...(sourceIp === null ? {} : { sourceIp }),
    });
  });
}

/** The pool as the identity service's queries expect it: each statement on a connection of its own, with no tenant set. */
function statements(pool: pg.Pool): {
  query<R extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
} {
  return {
    async query<R extends Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]> {
      const result = await pool.query<R>(sql, params === undefined ? [] : [...params]);
      return result.rows;
    },
  };
}

/** A verifier that also accepts the sessions this API issued, and hands everything else to the provider's. */
export function withSessions(provider: Verify, pool: pg.Pool): Verify {
  const db = statements(pool);
  return async (request) => {
    const token = bearerToken(request);
    if (!isSessionToken(token)) return provider(request);
    const externalId = await sessionExternalId(db, token);
    return externalId === null ? null : { externalId };
  };
}

export function sessionRoutes(options: SessionRoutesOptions): Hono {
  const app = new Hono();
  const db = statements(options.pool);

  const nobody = (c: Context): Response =>
    c.json(
      {
        code: 'AUTH_INVALID' as const,
        message: 'That credential does not resolve to an account here.',
        requestId: requestIdFor(c),
      },
      HTTP_STATUS.AUTH_INVALID as 401,
    );

  app.post('/', async (c) => {
    const verified = await options.verify(c.req.raw);
    const attempt = signInAttempt(options.signIn, c.req.raw, verified);
    let known = false;
    try {
      await attempt.refuseIfOver();
      if (verified !== null) {
        // A session is for somebody: a person in a tenant or an operator. Whether
        // that person may use a given app is the app's and the route's to refuse.
        const found = await options.pool.query(
          `SELECT 1 FROM identity.resolve_principal($1)
           UNION ALL
           SELECT 1 FROM tenancy.resolve_platform_principal($1)`,
          [verified.externalId],
        );
        known = found.rows.length > 0;
      }
      if (!known) await attempt.failed();
    } catch (error) {
      if (error instanceof RateLimited) return rateLimited(c, 'sign-in', error.retryAfterSeconds);
      throw error;
    }
    if (!known || verified === null) return nobody(c);

    const session = await openSession(db, verified.externalId);
    // a sign-in the trail could not record is not one: the session it opened is closed, and the failure is the answer
    try {
      await recordSignIn(c, options.pool, verified.externalId, options.addressOf?.(c.req.raw) ?? null);
    } catch (error) {
      await closeSession(db, session.token).catch(() => undefined);
      throw error;
    }
    // It is a credential now: nothing between here and the app keeps a copy.
    c.header('Cache-Control', 'no-store');
    return c.json(session, 201);
  });

  /**
   * Whether the bearer is a live session. It tells a caller only about a token it
   * already holds. The console needs it: it refuses an ended session and a tenant's
   * login in the same words, and only the first should be sent to sign in.
   */
  app.get('/', async (c) => {
    const token = bearerToken(c.req.raw);
    c.header('Cache-Control', 'no-store');
    return c.json({ alive: isSessionToken(token) && (await sessionExternalId(db, token)) !== null });
  });

  /** Always the same answer: there is nothing to tell a caller about a token it holds or does not. */
  app.delete('/', async (c) => {
    const token = bearerToken(c.req.raw);
    if (isSessionToken(token)) await closeSession(db, token);
    return c.json({ ok: true });
  });

  return app;
}
