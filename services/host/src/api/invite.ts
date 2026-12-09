import { Hono, type Context } from 'hono';
import type pg from 'pg';
import { HTTP_STATUS, acceptInviteInput, type TenantId } from '@cog/contracts';
import { systemContext, withTenant, requestIdFor } from '@cog/service-kit';
import { rateLimited, type Limit, type RateLimiter } from '../rate-limit.js';
import { AcceptConflict, acceptInvite, hashInviteToken } from '@cog/identity';
import { insertAuditRecord } from '@cog/workflow';
import { cleaned } from './audit-trail.js';

/**
 * Redeeming an invitation — the one route a person reaches before they exist.
 *
 * **Mounted OUTSIDE `/api/v1`, and that is the point.** `tenantMiddleware`
 * resolves a principal from the credential and answers `TENANT_NOT_RESOLVED`
 * when it cannot; the whole premise here is that it cannot, because the
 * redeemer has no principal until this route creates one. Mounting it under
 * `/api/v1` would not merely fail at runtime — `TENANT_SCOPED_PREFIXES` is
 * `['/api/v1']`, so the route audit would count it as protected by prefix while
 * it sat there unprotected. A tenantless route belongs on a tenantless prefix,
 * named in `TENANTLESS_ROUTES` with its reason, next to `/connector/v1`.
 *
 * The tenant comes from the TOKEN, through `identity.tenant_for_invite` — the
 * same SECURITY DEFINER bootstrap shape as `resolve_principal`, returning two
 * ids and nothing else. Everything after that runs inside `withTenant`, so the
 * writes that decide what gets minted happen under RLS.
 *
 * No limit per token: this takes a 256-bit token compared by hash, which no
 * one guesses, and a limit per token would let anyone with a spare afternoon
 * lock out the real invitee. The limit is per TENANT, counted when one is taken
 * up (`invites:accept`, `rate-limit.ts`): it bounds how fast logins can be minted
 * into one organisation, whoever holds the tokens. It is a coarse bound: requests
 * arriving together can pass it by a few, each with a link a manager made.
 */

export interface InviteRoutesOptions {
  readonly pool: pg.Pool;
  /** The same verifier the principal resolver uses. Returns a provider id. */
  readonly verify: (request: Request) => Promise<{ externalId: string; email?: string } | null>;
  /** Acceptances per tenant (`rate-limit.ts`). Absent, none are counted. */
  readonly acceptLimit?: { readonly limiter: RateLimiter; readonly limit: Limit };
  /** The client's address, for the trail. */
  readonly addressOf?: (request: Request) => string | null;
}

export function inviteRoutes(options: InviteRoutesOptions): Hono {
  const app = new Hono();

  /**
   * ONE REFUSAL FOR EVERY REASON.
   *
   * Unknown token, expired token, already redeemed, another address, an inviter
   * since disabled, address taken, identity already in use — all of it answers this. Distinguishing them tells whoever
   * is holding a token which of their guesses was once real, or confirms that a
   * particular colleague already has a login here. `checkInvite` makes the same
   * point about its own rejection type; this is where it is honoured.
   */
  const refuse = (c: Context, requestId: string): Response =>
    c.json(
      {
        code: 'VALIDATION_FAILED' as const,
        message: 'That invitation cannot be used. Ask for a new one.',
        requestId,
      },
      HTTP_STATUS.VALIDATION_FAILED as 400,
    );

  app.post('/accept', async (c) => {
    // the server's own id, never the caller's (RPT-C-22)
    const requestId = requestIdFor(c);

    // The credential still has to verify. The token says which invitation; the
    // credential says who is redeeming it, and that identity is what the
    // principal will authenticate as forever afterwards. Accepting a token with
    // no verified identity would mint a login nobody can sign in to at best,
    // and one anybody can claim at worst.
    const verified = await options.verify(c.req.raw);
    if (verified === null) return refuse(c, requestId);

    const parsed = acceptInviteInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return refuse(c, requestId);

    // The bootstrap read: no tenant is set, and this is one of the two queries
    // in the system entitled to run that way.
    const { rows } = await options.pool.query<{ tenant_id: string; invite_id: string }>(
      'SELECT * FROM identity.tenant_for_invite($1)',
      [hashInviteToken(parsed.data.token)],
    );
    const found = rows[0];
    if (found === undefined) return refuse(c, requestId);

    // The firm's budget counts invitations accepted, and is charged when one is. Charged on every try, anybody holding
    // any link of the firm's, spent ones included, could use it up and shut out everybody the firm has invited.
    const budget = options.acceptLimit;
    const bucket = `invites:accept:${found.tenant_id}`;
    if (budget !== undefined) {
      const [verdict] = await budget.limiter.peekMany([{ bucket, limit: budget.limit }]);
      if (verdict?.allowed === false) return rateLimited(c, 'invites', verdict.retryAfterSeconds);
    }

    try {
      const result = await withTenant(
        options.pool,
        systemContext(found.tenant_id as TenantId, requestId),
        async (tx) => {
          const invite = async (): Promise<Record<string, unknown> | undefined> => {
            const [row] = await tx.query<Record<string, unknown>>('SELECT * FROM identity.invites WHERE id = $1', [found.invite_id]);
            return row === undefined ? undefined : cleaned(row);
          };
          const before = await invite();
          const accepted = await acceptInvite(tx, {
            tenantId: found.tenant_id,
            inviteId: found.invite_id,
            externalId: verified.externalId,
            verifiedAddress: verified.email ?? verified.externalId,
          });
          // on the firm's trail, by the person it made, in the transaction that made them (RPT-E-3)
          if (accepted.ok) {
            const sourceIp = options.addressOf?.(c.req.raw) ?? undefined;
            await insertAuditRecord(tx, {
              tenantId: found.tenant_id,
              actorId: accepted.principal.principalId,
              actorKind: accepted.principal.kind,
              action: 'invite.redeemed',
              entityType: 'invite',
              entityId: found.invite_id,
              before,
              after: await invite(),
              requestId,
              ...(sourceIp === undefined ? {} : { sourceIp }),
            });
          }
          return accepted;
        },
      );

      if (!result.ok) return refuse(c, requestId);
      // After the commit, so a failure here is not a refusal of what has already happened: the budget misses one.
      if (budget !== undefined) await budget.limiter.hit(bucket, budget.limit).catch(() => undefined);

      // What they became, and nothing more. No principal id: it is an internal
      // identifier, and the client learns everything it needs at first sign-in
      // from `/me/entitlements`.
      return c.json({ kind: result.principal.kind, email: result.principal.email }, 201);
    } catch (error) {
      // Thrown from inside the transaction precisely so the claim is rolled
      // back — see `AcceptConflict`. By the time it is caught here the
      // invitation is unaccepted again and still usable by the right person.
      if (error instanceof AcceptConflict) return refuse(c, requestId);
      throw error;
    }
  });

  return app;
}
