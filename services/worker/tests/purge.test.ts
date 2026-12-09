import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type pg from 'pg';
import { purgeExpiredIdempotencyKeys } from '../src/purge.js';

/** A pool that records every statement and the tenant each ran under. */
function recordingPool(tenants: string[], expiredPerTenant: number): { pool: pg.Pool; ran: Array<{ tenant: string | null; sql: string }> } {
  const ran: Array<{ tenant: string | null; sql: string }> = [];
  let current: string | null = null;
  // an EventEmitter, as a pg client is: `withTenant` listens on it for a lost connection while it holds it
  const client = Object.assign(new EventEmitter(), {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('set_config') && params?.[0] === 'app.tenant_id') current = params[1] as string;
      if (sql === 'COMMIT' || sql === 'ROLLBACK') current = null;
      ran.push({ tenant: current, sql });
      return { rows: sql.startsWith('DELETE') ? Array.from({ length: expiredPerTenant }, () => ({ key: 'k' })) : [] };
    },
    release: () => undefined,
  });
  const pool = {
    query: async () => ({ rows: tenants.map((id) => ({ id })) }),
    connect: async () => client,
  } as unknown as pg.Pool;
  return { pool, ran };
}

describe('purging expired idempotency keys', () => {
  it('deletes each tenant’s expired keys under that tenant, and none without one', async () => {
    const A = '11111111-1111-4111-8111-111111111111';
    const B = '22222222-2222-4222-8222-222222222222';
    const { pool, ran } = recordingPool([A, B], 2);
    expect(await purgeExpiredIdempotencyKeys(pool)).toEqual({ tenants: 2, deleted: 4 });
    const deletes = ran.filter((r) => r.sql.startsWith('DELETE'));
    expect(deletes.map((d) => d.tenant)).toEqual([A, B]);
    expect(deletes.every((d) => /expires_at < now\(\)/.test(d.sql))).toBe(true);
  });
});
