import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { Context, MiddlewareHandler, Next } from 'hono';
import type { Pool } from 'pg';
import { HTTP_STATUS, type Principal, type TenantContext, type TenantId } from '@cog/contracts';
import { withTenant, type TenantTx } from '../tenant-context.js';
import { forRequest, type Logger } from '../logger.js';
import { SAFE_MESSAGES } from '../http-errors.js';

/**
 * The tenant middleware — the seam between HTTP and the database.
 *
 * Every request that touches a tenant table passes through here, and this is
 * the only place a `TenantContext` is constructed. ADR-0006's rule is that the
 * context is resolved once, from the authenticated principal, and carried
 * explicitly — never read from a global, an ambient store, or a request body.
 *
 * The legacy is the argument for that rule: its RPC route dispatches
 * `api[method](...args, session)` with arguments padded but never truncated, so
 * a client-supplied argument binds to `session`, and seven modules accept a
 * payload object as the session when none was resolved. A context a caller can
 * *pass in* is not a context.
 */

/**
 * Nobody was identified (CF-RG-47): the request carried no credential (AUTH_REQUIRED), or one that verifies nobody, or
 * nobody this system knows (AUTH_INVALID). A resolver throws it and the middleware answers 401, the contract's two
 * authentication codes. Somebody identified who belongs to no organisation is the resolver's `null`, answered 403
 * TENANT_NOT_RESOLVED: the isolation layer refusing, which is another failure and keeps its own code.
 */
export class Unidentified extends Error {
  override readonly name = 'Unidentified';
  constructor(readonly credential: 'absent' | 'invalid') {
    super(credential === 'absent' ? 'no credential' : 'a credential that identifies nobody');
  }
}

/** Whether a request carried a credential at all: an `Authorization` header, whatever is in it. */
export function credentialOf(request: Request): 'absent' | 'invalid' {
  return request.headers.get('authorization') === null ? 'absent' : 'invalid';
}

/** Resolves a credential to a principal. Implemented by the composition root (`services/host/src/principal-resolver.ts`). */
export interface PrincipalResolver {
  resolve(
    request: Request,
  ): Promise<{ tenantId: TenantId; principal: Principal } | null>;
}

export interface TenantMiddlewareOptions {
  readonly pool: Pool;
  readonly resolver: PrincipalResolver;
  readonly logger: Logger;
  /** The client's address, as the host tells it (a trusted proxy's, or the browser's through the app's server key). */
  readonly addressOf?: (request: Request) => string | null;
}

/**
 * A rate limit refused the request. `bucket` is what the refusal names —
 * `sign-in`, `api`, `invites` — and never the limit or the count behind it.
 */
export class RateLimited extends Error {
  override readonly name = 'RateLimited';
  constructor(
    readonly bucket: string,
    readonly retryAfterSeconds: number,
  ) {
    super(`rate limited: ${bucket}`);
  }
}

/** Keys the middleware sets on the Hono context. */
export const CTX_TENANT = 'cog.tenantContext' as const;
export const CTX_TX = 'cog.tx' as const;
export const CTX_KEEP_REFUSAL = 'cog.keep-refusal' as const;
export const CTX_LOGGER = 'cog.logger' as const;
/** The id of the trace a request is in, set by whatever started its span. */
export const CTX_TRACE_ID = 'cog.traceId' as const;

/**
 * Read the tenant context inside a handler.
 *
 * Throws rather than returning undefined: a handler that reached this point
 * without a context is mounted outside the middleware, and returning
 * `undefined` would let it run an unscoped query. Failing loudly is the only
 * safe behaviour, and the route-coverage test exists so it never happens in
 * production.
 */
export function tenantOf(c: Context): TenantContext {
  const ctx = c.get(CTX_TENANT) as TenantContext | undefined;
  if (ctx === undefined) {
    throw new Error('handler is mounted outside the tenant middleware');
  }
  return ctx;
}

/**
 * This refusal is itself the record: a refused attempt on the audit trail is what the trail is for. Everything else a
 * refused request wrote goes with the rollback, so call this only where the only write is that record.
 */
export function keepRefusal(c: Context): void {
  c.set(CTX_KEEP_REFUSAL, true);
}

/** Whether this request's refusal commits. Only then is the transaction still good, and what it wrote still there to tidy. */
export function refusalIsKept(c: Context): boolean {
  return c.get(CTX_KEEP_REFUSAL) === true;
}

export function txOf(c: Context): TenantTx {
  const tx = c.get(CTX_TX) as TenantTx | undefined;
  if (tx === undefined) {
    throw new Error('handler is mounted outside the tenant middleware');
  }
  return tx;
}

const CTX_REQUEST_ID = 'requestId';

/**
 * The request's id, set on the answer: the caller's own, or a new one. One place, so whatever RPT-C-22 decides about a
 * caller's id reaches every answer that names one — the tenant's, and the body limit's, which answers before any tenant.
 */
export function requestIdFor(c: Context): string {
  // the server's own, made once per request: a caller's `x-request-id` is never taken, as it was written into the audit
  // trail as whatever the caller chose, at any length (RPT-C-22). Every answer that names the request quotes this one,
  // the body as well as the header (CF-RG-48).
  const made = c.get(CTX_REQUEST_ID) as string | undefined;
  if (made !== undefined) return made;
  const requestId = randomUUID();
  c.set(CTX_REQUEST_ID, requestId);
  c.header('x-request-id', requestId);
  return requestId;
}

/**
 * Resolve the principal, open one transaction, run the handler inside it.
 *
 * **One `withTenant` per request, not per route group.** The transaction is a
 * unit of work: holding one open across an external call pins a pooled server
 * connection for its duration and turns a slow dependency into pool
 * exhaustion. This is the place that rule either holds or quietly stops
 * holding.
 */
export function tenantMiddleware(options: TenantMiddlewareOptions): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const requestId = requestIdFor(c);

    let resolved: Awaited<ReturnType<PrincipalResolver['resolve']>>;
    try {
      resolved = await options.resolver.resolve(c.req.raw);
    } catch (error) {
      if (error instanceof Unidentified) {
        const code = error.credential === 'absent' ? ('AUTH_REQUIRED' as const) : ('AUTH_INVALID' as const);
        // a 401 says how to authenticate (RFC 9110 §11.6.1): a bearer credential; `invalid_token` when one was sent and is nobody's
        c.header('WWW-Authenticate', error.credential === 'invalid' ? 'Bearer error="invalid_token"' : 'Bearer');
        return c.json({ code, message: SAFE_MESSAGES[code], requestId }, HTTP_STATUS[code] as 401);
      }
      if (!(error instanceof RateLimited)) throw error;
      // Named by bucket, never by its limit or its count: a refusal that says
      // "10 per 15 minutes" tells a guesser exactly how fast to go.
      c.header('Retry-After', String(error.retryAfterSeconds));
      return c.json(
        { code: 'RATE_LIMITED' as const, message: `Too many requests for ${error.bucket}. Try again after the time in Retry-After.`, requestId },
        HTTP_STATUS.RATE_LIMITED as 429,
      );
    }

    if (resolved === null) {
      // TENANT_NOT_RESOLVED, not AUTH_INVALID: somebody was identified, and belongs to no organisation (a platform
      // operator at a tenant's door). Nobody identified is `Unidentified`, above.
      //
      // They are different failures and the distinction is load-bearing: under
      // RLS a query with no tenant set returns ZERO ROWS rather than erroring,
      // so "the isolation layer refused" is otherwise indistinguishable from
      // "the table is empty". This code is what makes that loud.
      return c.json(
        {
          code: 'TENANT_NOT_RESOLVED' as const,
          message: 'No organisation could be determined for this request.',
          requestId,
        },
        HTTP_STATUS.TENANT_NOT_RESOLVED as 403,
      );
    }

    const ctx: TenantContext = {
      tenantId: resolved.tenantId,
      principal: resolved.principal,
      requestId,
    };

    c.set(CTX_TENANT, ctx);
    // The trace this request is in, when one was started for it (`CTX_TRACE_ID`),
    // on every line its logger writes — so a log line leads to its trace.
    const traceId = c.get(CTX_TRACE_ID) as string | undefined;
    const requestLogger = forRequest(options.logger, ctx);
    c.set(CTX_LOGGER, traceId === undefined ? requestLogger : requestLogger.child({ traceId }));

    const address = options.addressOf?.(c.req.raw) ?? null;
    await withTenant(options.pool, ctx, async (tx) => {
      c.set(CTX_TX, tx);
      // The client's address, for the trail (`workflow.audit_events.source_ip`, RPT-E-3): every writer reads it from the
      // transaction, the approval engine included, which has no request to ask. Only an address, and none with a zone id:
      // anything else would make the trail's `inet` cast fail inside the write that names it.
      if (address !== null && isIP(address) !== 0 && !address.includes('%')) await tx.query('SELECT set_config($1, $2, true)', ['app.source_ip', address]);
      await next();

      // A request that failed, or was refused, must not commit. Hono records the
      // status rather than throwing, so without this a handler that writes and then
      // answers 4xx or 5xx leaves its partial writes committed: a refused handover
      // left a project behind, and a refused client decision left the decision
      // (RPT-D-2). What a refusal is meant to keep, it says so (`keepRefusal`).
      const status = c.res.status;
      if (status >= 500 || (status >= 400 && !refusalIsKept(c))) {
        throw new HandlerFailed(status);
      }
    }).catch((error: unknown) => {
      if (error instanceof HandlerFailed) return; // response already set
      throw error;
    });
  };
}

class HandlerFailed extends Error {
  constructor(readonly status: number) {
    super(`handler responded ${status}; rolling back`);
  }
}
