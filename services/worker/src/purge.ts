import type pg from 'pg';
import type { TenantId } from '@cog/contracts';
import { systemContext, withTenant } from '@cog/service-kit';

/**
 * Delete expired idempotency keys (ADR-0017), one tenant at a time.
 *
 * A key lives 24 hours. The table is under FORCE row-level security like every
 * tenant table, so there is no statement that reaches every tenant's keys at
 * once — and there should not be. The purge sets each tenant in turn, as a
 * request would, and deletes that tenant's expired keys.
 *
 * `pool` connects as `app_runtime` (§12 row 36): the tenants come from
 * `tenancy.tenant_ids_for_jobs()` (0117), ids only, and each pass sees only its
 * own tenant's keys because the policy pair says so — not because the DELETE
 * is careful. It used to run as the superuser, which ignores the policies, so
 * the first pass deleted every tenant's expired keys.
 */
export async function purgeExpiredIdempotencyKeys(pool: pg.Pool): Promise<{ tenants: number; deleted: number }> {
  const { rows: tenants } = await pool.query<{ id: string }>('SELECT tenant_id AS id FROM tenancy.tenant_ids_for_jobs() AS t(tenant_id)');
  let deleted = 0;
  for (const tenant of tenants) deleted += await purgeTenant(pool, tenant.id);
  return { tenants: tenants.length, deleted };
}

/** One tenant's pass: its expired keys, and nobody else's. */
export async function purgeTenant(pool: pg.Pool, tenantId: string): Promise<number> {
  const gone = await withTenant(pool, systemContext(tenantId as TenantId, 'purge-idempotency-keys'), (tx) =>
    tx.query('DELETE FROM tenancy.idempotency_keys WHERE expires_at < now() RETURNING key'),
  );
  return gone.length;
}
