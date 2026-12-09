import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeExpiredIdempotencyKeys, purgeTenant } from '@cog/worker';

/**
 * The idempotency-key purge as the worker now runs it (§12 row 36): as
 * `app_runtime`, never a superuser, listing tenants through
 * `tenancy.tenant_ids_for_jobs()` (0117) and working each with that tenant set.
 * A pass in tenant A leaves tenant B's expired keys until B's own pass — which
 * the superuser, ignoring the policy pair, never did.
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';
const TENANT_C = '33333333-3333-4333-8333-333333333333';
const PERSON = { [TENANT_A]: '3a000000-0000-4000-8000-000000000001', [TENANT_B]: '3b000000-0000-4000-8000-000000000001', [TENANT_C]: '3c000000-0000-4000-8000-000000000001' };

let postgres: StartedTestContainer;
let admin: pg.Client;
let runtime: pg.Pool;

async function keys(tenant: string): Promise<{ expired: number; live: number }> {
  const { rows } = await admin.query<{ expired: number; live: number }>(
    `SELECT count(*) FILTER (WHERE expires_at < now())::int AS expired, count(*) FILTER (WHERE expires_at >= now())::int AS live
       FROM tenancy.idempotency_keys WHERE tenant_id = $1`,
    [tenant],
  );
  return rows[0] ?? { expired: -1, live: -1 };
}

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({ POSTGRES_USER: 'cog', POSTGRES_PASSWORD: 'cog_local_dev', POSTGRES_DB: 'cog' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const port = postgres.getMappedPort(5432);
  admin = new pg.Client({ host: 'localhost', port, user: 'cog', password: 'cog_local_dev', database: 'cog' });
  await admin.connect();
  const migrations: Array<{ id: string; path: string }> = [];
  for (const service of readdirSync(SERVICES_DIR)) {
    const d = join(SERVICES_DIR, service, 'src/infrastructure/migrations');
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) if (f.endsWith('.sql')) migrations.push({ id: f, path: join(d, f) });
  }
  for (const m of migrations.sort((a, b) => a.id.localeCompare(b.id))) await admin.query(readFileSync(m.path, 'utf8'));
  await admin.query(`ALTER ROLE app_runtime LOGIN PASSWORD 'runtime_pw'`);

  for (const [t, slug] of [
    [TENANT_A, 'aarambh'],
    [TENANT_B, 'dvitiya'],
    [TENANT_C, 'bina-directory'],
  ] as const) {
    await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, 'T', 'https://x.example')`, [t, slug]);
    // A and B were provisioned, so the directory knows them; C was written
    // straight into the table, as only a fixture is.
    if (t !== TENANT_C) {
      await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, $2, 'T')`, [t, slug]);
    }
    const person = PERSON[t];
    await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email) VALUES ($1, $2, 'staff', $3, $3)`, [t, person, `${slug}@example.test`]);
    for (const [key, expires] of [
      ['expired-key-1', "now() - interval '1 hour'"],
      ['live-key-0001', "now() + interval '1 hour'"],
    ] as const) {
      await admin.query(
        `INSERT INTO tenancy.idempotency_keys (tenant_id, principal_id, key, request_hash, state, expires_at)
         VALUES ($1, $2, $3, $4, 'in_flight', ${expires})`,
        [t, person, key, 'a'.repeat(64)],
      );
    }
  }
  runtime = new pg.Pool({ host: 'localhost', port, user: 'app_runtime', password: 'runtime_pw', database: 'cog', max: 2 });
}, 300_000);

afterAll(async () => {
  await runtime?.end().catch(() => undefined);
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

describe('the purge, as the runtime role', () => {
  it('connects as a role that is neither superuser nor BYPASSRLS', async () => {
    const { rows } = await runtime.query<{ rolsuper: boolean; rolbypassrls: boolean; current_user: string }>(
      'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]).toEqual({ current_user: 'app_runtime', rolsuper: false, rolbypassrls: false });
  });

  it('lists the provisioned tenants through the definer function, ids only, and cannot read the directory itself', async () => {
    const { rows } = await runtime.query<{ id: string }>('SELECT id FROM tenancy.tenant_ids_for_jobs() AS t(id)');
    expect(rows.map((r) => r.id)).toEqual([TENANT_A, TENANT_B]);
    await expect(runtime.query('SELECT tenant_id FROM tenancy.tenant_directory')).rejects.toThrow(/permission denied/);
  });

  it('a pass in tenant A leaves tenant B’s expired keys until B’s own pass', async () => {
    expect(await purgeTenant(runtime, TENANT_A)).toBe(1);
    expect(await keys(TENANT_A)).toEqual({ expired: 0, live: 1 });
    expect(await keys(TENANT_B)).toEqual({ expired: 1, live: 1 });

    expect(await purgeTenant(runtime, TENANT_B)).toBe(1);
    expect(await keys(TENANT_B)).toEqual({ expired: 0, live: 1 });
  });

  it('the whole purge works every listed tenant, and reaches no tenant the directory does not know', async () => {
    await admin.query(
      `INSERT INTO tenancy.idempotency_keys (tenant_id, principal_id, key, request_hash, state, expires_at)
       VALUES ($1, $2, 'expired-key-2', $3, 'in_flight', now() - interval '1 hour')`,
      [TENANT_A, PERSON[TENANT_A], 'b'.repeat(64)],
    );
    expect(await purgeExpiredIdempotencyKeys(runtime)).toEqual({ tenants: 2, deleted: 1 });
    expect(await keys(TENANT_A)).toEqual({ expired: 0, live: 1 });
    // C is not in the directory, so no job reaches it (§12, recorded)
    expect(await keys(TENANT_C)).toEqual({ expired: 1, live: 1 });
  });
});
