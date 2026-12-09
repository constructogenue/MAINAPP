import type pg from 'pg';
import type { Principal, TenantId } from '@cog/contracts';
import { RateLimited, Unidentified, credentialOf, type PrincipalResolver } from '@cog/service-kit';
import { signInAttempt, type SignInLimits } from './rate-limit.js';

/**
 * Resolving a request to a principal.
 *
 * This runs **before** any tenant context exists — that is the whole point, and
 * it is the bootstrap problem at the centre of every row-level-security design:
 * a tenant-scoped read with no tenant set returns zero rows, so nothing could
 * ever authenticate.
 *
 * The answer is a SECURITY DEFINER function owned by `app_auth`, reading an
 * `app_auth`-owned lookup table that `app_runtime` has **no grant on at all**.
 * The function returns two ids and nothing else — no email, no roles list, no
 * enumeration. See migration `0003`.
 *
 * Lives in the host rather than in `services/identity` because it is composition:
 * it needs the pool, and no service is allowed to own that.
 */

export interface ResolverOptions {
  readonly pool: pg.Pool;
  /**
   * Verifies the incoming credential and returns the provider's user id.
   *
   * Injected so the host can be run against the local development adapter or
   * WorkOS without either being compiled in. There is deliberately no fallback:
   * a provider that silently degrades to "local" in production is an
   * authentication bypass, which is exactly the shape of the legacy's silent
   * fallback to an in-memory JWT secret.
   */
  readonly verify: (request: Request) => Promise<{ externalId: string } | null>;
  /**
   * The sign-in and per-tenant API limits (`rate-limit.ts`). Absent, nothing is
   * counted — which only a test that is not about limits should choose.
   */
  readonly rateLimit?: SignInLimits;
}

export function createPrincipalResolver(options: ResolverOptions): PrincipalResolver {
  return {
    async resolve(request: Request) {
      const limits = options.rateLimit;
      const verified = await options.verify(request);
      const attempt = signInAttempt(limits, request, verified);
      await attempt.refuseIfOver();
      // nobody identified: 401, no credential or one that is nobody's (CF-RG-47); charged as a failed sign-in as before
      const failed = async (): Promise<never> => {
        await attempt.failed();
        throw new Unidentified(credentialOf(request));
      };
      if (verified === null) return failed();

      // Not inside withTenant: there is no tenant yet. This is the one query in
      // the system that legitimately runs without a tenant context, and it can
      // only ever return a single row for an exact external id.
      const { rows } = await options.pool.query<{
        tenant_id: string;
        principal_id: string;
      }>('SELECT * FROM identity.resolve_principal($1)', [verified.externalId]);

      const row = rows[0];
      if (row === undefined) {
        // An operator at a tenant's door is refused and not charged, as a tenant's
        // login at the console is: neither failed to sign in, and the two doors
        // share an identifier's bucket, so ten of these would lock the console.
        const operator = await options.pool.query('SELECT 1 FROM tenancy.resolve_platform_principal($1)', [verified.externalId]);
        return operator.rows.length > 0 ? null : failed();
      }

      // One tenant's requests per minute, whoever in it sends them.
      if (limits !== undefined) {
        const api = await limits.limiter.hit(`api:${row.tenant_id}`, limits.limits.apiPerTenant);
        if (!api.allowed) throw new RateLimited('api', api.retryAfterSeconds);
      }

      // Roles are read separately, INSIDE the tenant context, by the handler
      // that needs them — not returned by the bootstrap function. Widening that
      // function to return roles would make it an enumeration surface for the
      // one query that runs unscoped.
      const principal: Principal = {
        kind: 'staff',
        id: row.principal_id,
        roles: [],
      };

      return { tenantId: row.tenant_id as TenantId, principal };
    },
  };
}
