import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { Pool } from 'pg';
import type { TenantContext, TenantId } from '@cog/contracts';
import { TenantContextError, withTenant, withoutTenant } from '../src/index.js';

/**
 * Behaviour of the wrapper itself. The SQL-level guarantee — that a policy
 * denies across a reused pooled connection — is proved separately, against real
 * Postgres behind real PgBouncer, in services/tenancy's isolation suite. These
 * tests cover what that suite cannot see: how the wrapper treats the client.
 */

const TENANT: TenantId = '11111111-1111-4111-8111-111111111111' as TenantId;

function stubPool() {
  const queries: string[] = [];
  const release = vi.fn();
  // a pg client is an EventEmitter: 'error' is how it says its connection is gone
  const client = Object.assign(new EventEmitter(), {
    // TWO parameters, because `withTenant` passes two. The stub declared only
    // `sql`, so `mock.calls[n][1]` — the bind parameters, which the assertion
    // below is entirely about — was typed as not existing. Nothing reported it
    // because no test file was typechecked.
    query: vi.fn(async (sql: string, params?: readonly unknown[]) => {
      queries.push(sql);
      void params;
      return { rows: [] };
    }),
    release,
  });
  const pool = { connect: vi.fn(async () => client) } as unknown as Pool;
  return { pool, client, queries, release };
}

const ctx = (tenantId: string): TenantContext => ({
  tenantId: tenantId as TenantId,
  principal: { kind: 'staff', id: 'u1', roles: [] },
  requestId: 'req_1',
});

describe('withTenant', () => {
  it('sets the tenant inside an explicit transaction, via a bind parameter', async () => {
    const { pool, client, queries } = stubPool();
    await withTenant(pool, ctx(TENANT), async () => undefined);

    expect(queries[0]).toBe('BEGIN');
    expect(queries[1]).toContain('set_config');
    expect(queries.at(-1)).toBe('COMMIT');

    // The tenant id is a parameter, never interpolated. Interpolating it inside
    // the layer whose job is tenant isolation is the injection vector this
    // whole design exists to close.
    const call = client.query.mock.calls.find((c) => String(c[0]).includes('set_config'));
    expect(call?.[1]).toEqual(['app.tenant_id', TENANT]);
  });

  it('opens a read-only transaction on one snapshot when asked, and sets the tenant the same way (RPT-D-11)', async () => {
    const { pool, client, queries } = stubPool();
    await withTenant(pool, ctx(TENANT), async () => undefined, { readOnlySnapshot: true });
    expect(queries[0]).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    expect(client.query.mock.calls.find((c) => String(c[0]).includes('set_config'))?.[1]).toEqual(['app.tenant_id', TENANT]);
    expect(queries.at(-1)).toBe('COMMIT');
  });

  it('rejects a tenant id that is not a uuid, before touching the database', async () => {
    // A malformed value reaching the policy raises 22P02 — a refusal that blames
    // the caller for a fault in the context.
    const { pool } = stubPool();
    await expect(withTenant(pool, ctx('not-a-uuid'), async () => 1)).rejects.toBeInstanceOf(
      TenantContextError,
    );
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it('rolls back and still releases when the callback throws', async () => {
    const { pool, queries, release } = stubPool();
    await expect(
      withTenant(pool, ctx(TENANT), async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(queries).toContain('ROLLBACK');
    expect(release).toHaveBeenCalled();
  });

  it('refuses a transaction handle used after it completed', async () => {
    // An un-awaited promise from a finished handler would otherwise run inside
    // the NEXT tenant's transaction, as that tenant.
    const { pool } = stubPool();
    let escaped: { query: (s: string) => Promise<unknown> } | undefined;
    await withTenant(pool, ctx(TENANT), async (tx) => {
      escaped = tx;
    });
    await expect(escaped?.query('SELECT 1')).rejects.toBeInstanceOf(TenantContextError);
  });

  it('hears a connection lost while it is held, discards it, and lets go of the listener after', async () => {
    const { pool, client, release } = stubPool();
    await withTenant(pool, ctx(TENANT), async () => {
      expect(client.listenerCount('error')).toBe(1);
      // what pg does when the server ends the session between two statements: with no listener, this would throw
      client.emit('error', new Error('terminating connection due to idle-in-transaction timeout'));
    });
    expect(release).toHaveBeenCalledWith(true);
    expect(client.listenerCount('error')).toBe(0);
  });

  it('returns a healthy connection to the pool, and lets go of the listener', async () => {
    const { pool, client, release } = stubPool();
    await withTenant(pool, ctx(TENANT), async () => undefined);
    expect(release).toHaveBeenCalledWith();
    expect(client.listenerCount('error')).toBe(0);
  });

  it('refuses a transaction handle used after its callback failed', async () => {
    // an iterator the callback handed out may still be pulled after the failure; it must not reach a pooled connection
    const { pool } = stubPool();
    let escaped: { query: (s: string) => Promise<unknown> } | undefined;
    await expect(
      withTenant(pool, ctx(TENANT), async (tx) => {
        escaped = tx;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(escaped?.query('SELECT 1')).rejects.toBeInstanceOf(TenantContextError);
  });

  it('never hands out release or connect', async () => {
    const { pool } = stubPool();
    await withTenant(pool, ctx(TENANT), async (tx) => {
      expect(Object.keys(tx)).toEqual(['query']);
      expect((tx as unknown as Record<string, unknown>)['release']).toBeUndefined();
      expect(Object.isFrozen(tx)).toBe(true);
    });
  });
});

describe('withoutTenant', () => {
  it('allows only the enqueue fan-out', async () => {
    const { pool } = stubPool();
    await expect(
      // @ts-expect-error — the type forbids it; the runtime must too.
      withoutTenant(pool, 'run-a-report-across-tenants', async () => 1),
    ).rejects.toBeInstanceOf(TenantContextError);
  });

  it('permits enumerating tenants to enqueue', async () => {
    const { pool } = stubPool();
    await expect(
      withoutTenant(pool, 'enumerate-tenants-to-enqueue', async () => 'ok'),
    ).resolves.toBe('ok');
  });
});
