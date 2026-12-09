import { createHash } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { API_ROUTES, HTTP_STATUS } from '@cog/contracts';
import { refusalIsKept, tenantOf, txOf, requestIdFor } from '@cog/service-kit';

/**
 * Idempotency keys (ADR-0017), for the routes the contracts mark `idempotent`.
 *
 * Mounted inside the tenant middleware, so the caller is resolved and the
 * request's transaction is open. With no `Idempotency-Key`, or on any other
 * route, it does nothing.
 *
 *   1. The key is CLAIMED on the request's own transaction, under an advisory lock that lasts as long as it does: a
 *      concurrent request with the same key cannot take the lock and is answered 409, rather than queueing on the row.
 *   2. The handler runs. On success its response is written onto the key in that same transaction, so the key is `done`
 *      exactly when the record exists — the one cannot commit without the other.
 *   3. On any failure the transaction rolls back and takes the claim with it, so the same key can be retried.
 *
 * A later request with the key: the same request, done, is answered with the
 * stored response and runs nothing; a different request is 422; one still in
 * flight is 409. A claim older than two minutes is abandoned — the statement
 * timeout is 30 seconds — and is taken over; a key older than a day is expired
 * and taken over too. The worker deletes expired keys.
 */

export const KEY_FORMAT = /^[A-Za-z0-9_.:-]{8,100}$/;
/** An in-flight claim older than this belongs to a request that is gone. */
const ABANDONED_AFTER = '2 minutes';

interface Stored {
  request_hash: string;
  state: 'in_flight' | 'done';
  response_status: number | null;
  response_body: string | null;
  reusable: boolean;
}

type Claim =
  | { kind: 'claimed' }
  | { kind: 'replay'; status: number; body: string }
  | { kind: 'mismatch' }
  | { kind: 'in_flight' };

const IDEMPOTENT = Object.values(API_ROUTES)
  .filter((route) => route.idempotent === true)
  .map((route) => ({
    method: route.method,
    pattern: new RegExp(`^${route.path.replace(/:[A-Za-z0-9_]+/g, '[^/]+')}$`),
  }));

/** Whether a request is to a route the contracts mark idempotent. */
export function isIdempotentRoute(method: string, path: string): boolean {
  return IDEMPOTENT.some((r) => r.method === method && r.pattern.test(path));
}

function refuse(c: Context, status: 409 | 422 | 400, code: 'CONFLICT' | 'VALIDATION_FAILED', message: string): Response {
  return c.json({ code, message, requestId: requestIdFor(c) }, status);
}

export function idempotency(): MiddlewareHandler {
  return async (c, next) => {
    const key = c.req.header('idempotency-key');
    if (key === undefined || !isIdempotentRoute(c.req.method, c.req.path)) return next();
    if (!KEY_FORMAT.test(key)) {
      return refuse(c, HTTP_STATUS.VALIDATION_FAILED as 400, 'VALIDATION_FAILED', 'Idempotency-Key must be 8 to 100 letters, digits, dots, colons, dashes or underscores.');
    }

    const ctx = tenantOf(c);
    const principalId = ctx.principal.id;
    // Hono keeps the body it read, so the handler reads it again after this.
    const body = await c.req.text();
    const hash = createHash('sha256').update(`${c.req.method}\n${c.req.path}\n${body}`, 'utf8').digest('hex');

    // On the request's own transaction, so a request holds one connection and cannot wait on the pool for a second while
    // it holds the first (RPT-D-1): at a full pool, every keyed create did. A row written here is invisible until it
    // commits, so what says "still being processed" is this lock, gone at commit or rollback; waiting on the row instead
    // would hold one request open behind the other for as long as the other took.
    const tx = txOf(c);
    const claim = await (async (): Promise<Claim> => {
      const [held] = await tx.query<{ locked: boolean }>(`SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked`, [
        `idempotency:${ctx.tenantId}:${principalId}:${key}`,
      ]);
      if (held?.locked !== true) return { kind: 'in_flight' };
      const inserted = await tx.query(
        `INSERT INTO tenancy.idempotency_keys (tenant_id, principal_id, key, request_hash, state)
         VALUES ($1, $2, $3, $4, 'in_flight')
         ON CONFLICT (tenant_id, principal_id, key) DO NOTHING
         RETURNING key`,
        [ctx.tenantId, principalId, key, hash],
      );
      if (inserted.length === 1) return { kind: 'claimed' };

      const [row] = await tx.query<Stored & Record<string, unknown>>(
        `SELECT request_hash, state, response_status, response_body,
                (expires_at < now() OR (state = 'in_flight' AND created_at < now() - interval '${ABANDONED_AFTER}')) AS reusable
           FROM tenancy.idempotency_keys
          WHERE principal_id = $1 AND key = $2`,
        [principalId, key],
      );
      if (row === undefined) return { kind: 'in_flight' }; // released between the two statements: retry
      if (row.reusable) {
        const taken = await tx.query(
          `UPDATE tenancy.idempotency_keys
              SET request_hash = $3, state = 'in_flight', response_status = NULL, response_body = NULL,
                  created_at = now(), expires_at = now() + interval '24 hours'
            WHERE principal_id = $1 AND key = $2
              AND (expires_at < now() OR (state = 'in_flight' AND created_at < now() - interval '${ABANDONED_AFTER}'))
            RETURNING key`,
          [principalId, key, hash],
        );
        if (taken.length === 1) return { kind: 'claimed' };
        return { kind: 'in_flight' };
      }
      if (row.request_hash !== hash) return { kind: 'mismatch' };
      if (row.state === 'in_flight' || row.response_status === null || row.response_body === null) return { kind: 'in_flight' };
      return { kind: 'replay', status: row.response_status, body: row.response_body };
    })();

    switch (claim.kind) {
      case 'replay':
        c.header('Idempotent-Replayed', 'true');
        // a 204 is answered as one: no body
        if (claim.body === '') return c.body(null, claim.status as 204);
        return c.body(claim.body, claim.status as 200, { 'content-type': 'application/json' });
      case 'mismatch':
        return refuse(c, 422, 'VALIDATION_FAILED', 'This Idempotency-Key was used for a different request. Use a new key for a new request.');
      case 'in_flight':
        return refuse(c, HTTP_STATUS.CONFLICT as 409, 'CONFLICT', 'A request with this Idempotency-Key is still being processed. Try again shortly.');
      case 'claimed':
        break;
    }

    await next();
    const status = c.res.status;
    if (status < 200 || status >= 300) {
      // A refusal rolls back and takes the claim with it. One kept for the trail commits, so no claim may survive it, or the
      // key would answer "still being processed" until it was abandoned. Not otherwise: a failed statement has aborted the
      // transaction, and nothing more can run on it.
      if (refusalIsKept(c)) {
        await tx.query(`DELETE FROM tenancy.idempotency_keys WHERE principal_id = $1 AND key = $2 AND state = 'in_flight'`, [principalId, key]);
      }
      return;
    }
    // Inside the request's transaction: done if and only if the record commits.
    await tx.query(
      `UPDATE tenancy.idempotency_keys
          SET state = 'done', response_status = $3, response_body = $4
        WHERE principal_id = $1 AND key = $2`,
      [principalId, key, status, await c.res.clone().text()],
    );
  };
}
