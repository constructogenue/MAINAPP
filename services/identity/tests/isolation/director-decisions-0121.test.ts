import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ROLES } from '@cog/contracts';
import { seedDefaultRoles } from '../../src/application/authz.js';

/**
 * Migration 0121 gives an existing tenant's director role `record_client_decision` (RPT-C-28), and only where the
 * role is still as it was seeded: the same rule, and the same reasons, as 0120 (`finance-grants-0120.test.ts`).
 *
 * The rows are FORCE RLS and the migrator holds no BYPASSRLS, so the file runs here as a role without BYPASSRLS,
 * holding only what the migration uses, against tenants seeded the way they were before the fix:
 *
 *   A  seeded, never edited                  → gets it, provisional
 *   B  seeded, then saved on Settings        → untouched (a confirmed grant)
 *   C  seeded, director retired              → untouched
 *   D  director saved with nothing ticked    → untouched (no grant at all)
 *   E  seeded, absent from tenant_directory  → untouched
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const MIGRATION = '0121_director_records_client_decisions.sql';

/** Duplicated from `tenant-tables.test.ts`, for the reason given there. */
function collectMigrations(servicesDir: string): Array<{ id: string; path: string }> {
  const found: Array<{ id: string; path: string }> = [];
  for (const service of readdirSync(servicesDir)) {
    const dir = join(servicesDir, service, 'src/infrastructure/migrations');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (file.endsWith('.sql')) found.push({ id: file, path: join(dir, file) });
    }
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

const TENANTS = {
  A: '0a000000-0000-4000-8000-000000000121',
  B: '0b000000-0000-4000-8000-000000000121',
  C: '0c000000-0000-4000-8000-000000000121',
  D: '0d000000-0000-4000-8000-000000000121',
  E: '0e000000-0000-4000-8000-000000000121',
} as const;
type Key = keyof typeof TENANTS;

let postgres: StartedTestContainer | undefined;
let admin: Client;
let migrationSql = '';

async function inTenant(tenantId: string, fn: () => Promise<unknown>): Promise<void> {
  await admin.query('BEGIN');
  await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
  await fn();
  await admin.query('COMMIT');
}

/** Every grant of one role in one tenant, as `kind:key:status`, read as the superuser. */
async function grantsOf(tenantId: string, role: string): Promise<string[]> {
  const { rows } = await admin.query<{ g: string }>(
    `SELECT grant_kind || ':' || grant_key || ':' || status AS g FROM identity.role_grants
      WHERE tenant_id = $1 AND role_key = $2`,
    [tenantId, role],
  );
  return rows.map((r) => r.g).sort();
}

const ADDED = ['action:record_client_decision:provisional'];
const added = (grants: string[]): string[] => grants.filter((g) => g.includes(':record_client_decision:'));

/** Run the migration file the way the runner does — one transaction — as a role without BYPASSRLS. */
async function runAsMigrator(): Promise<void> {
  await admin.query('BEGIN');
  await admin.query('SET LOCAL ROLE t_migrator');
  await admin.query(migrationSql);
  await admin.query('COMMIT');
}

let before: Record<Key, { director: string[]; admin: string[] }>;

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({ POSTGRES_USER: 'cog', POSTGRES_PASSWORD: 'cog_local_dev', POSTGRES_DB: 'cog' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  admin = new Client({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'cog', password: 'cog_local_dev', database: 'cog' });
  await admin.connect();

  const all = collectMigrations(SERVICES_DIR);
  const target = all.find((m) => m.id === MIGRATION);
  if (target === undefined) throw new Error(`${MIGRATION} not found`);
  migrationSql = readFileSync(target.path, 'utf8');
  // The database as it stood before 0121: every earlier migration, nothing after it.
  for (const { id, path } of all) if (id.localeCompare(MIGRATION) < 0) await admin.query(readFileSync(path, 'utf8'));

  for (const [key, id] of Object.entries(TENANTS) as Array<[Key, string]>) {
    await inTenant(id, async () => {
      await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, $3, $4)`, [
        id,
        `t0121-${key.toLowerCase()}`,
        `Tenant ${key}`,
        `https://${key.toLowerCase()}.example`,
      ]);
      await seedDefaultRoles({ query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params)).rows });
      // the seed as it was before the fix: a director without the power
      await admin.query(
        `DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'director' AND grant_key = 'record_client_decision'`,
        [id],
      );
    });
    if (key !== 'E') {
      await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, $2, $3)`, [id, `t0121-${key.toLowerCase()}`, `Tenant ${key}`]);
    }
  }
  // The superuser passes over RLS, so each of these names its tenant rather than trusting the context.
  await inTenant(TENANTS.B, () =>
    admin.query(
      `UPDATE identity.role_grants SET status = 'confirmed', set_by = 'owner', set_on = CURRENT_DATE WHERE tenant_id = $1 AND role_key = 'director'`,
      [TENANTS.B],
    ),
  );
  await inTenant(TENANTS.C, () =>
    admin.query(`UPDATE identity.role_catalog SET retired_at = now() WHERE tenant_id = $1 AND role_key = 'director'`, [TENANTS.C]),
  );
  await inTenant(TENANTS.D, () => admin.query(`DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'director'`, [TENANTS.D]));

  // Only what the migration uses, and no BYPASSRLS: what `cog_migrator` meets.
  await admin.query(`CREATE ROLE t_migrator NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA identity, tenancy TO t_migrator`);
  await admin.query(`GRANT SELECT ON tenancy.tenant_directory TO t_migrator`);
  await admin.query(`GRANT SELECT, INSERT ON identity.role_catalog, identity.role_grants TO t_migrator`);

  before = {} as typeof before;
  for (const [key, id] of Object.entries(TENANTS) as Array<[Key, string]>) {
    before[key] = { director: await grantsOf(id, 'director'), admin: await grantsOf(id, 'admin') };
  }
  await runAsMigrator();
});

afterAll(async () => {
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

describe("migration 0121: the director records a client's decision", () => {
  it('runs as a role that cannot bypass row level security', async () => {
    const { rows } = await admin.query<{ b: boolean; s: boolean }>(`SELECT rolbypassrls AS b, rolsuper AS s FROM pg_roles WHERE rolname = 't_migrator'`);
    expect(rows[0]).toEqual({ b: false, s: false });
  });

  it('seeds from defaults that carry the power (a stale contracts build would not, and prove nothing)', () => {
    expect(DEFAULT_ROLES.find((r) => r.key === 'director')?.actions).toContain('record_client_decision');
  });

  it('starts from the seed as it was: no tenant held the power', () => {
    for (const key of Object.keys(TENANTS) as Key[]) expect(added(before[key].director), key).toEqual([]);
    expect(before.A.director.length).toBeGreaterThan(0);
    expect(before.D.director).toEqual([]);
  });

  it('gives a director role nobody has edited the power, as provisional, and nothing else', async () => {
    const after = await grantsOf(TENANTS.A, 'director');
    expect(added(after)).toEqual(ADDED);
    expect(after.filter((g) => !ADDED.includes(g))).toEqual(before.A.director);
  });

  it('leaves a saved, a retired and an emptied director role, and a tenant outside the directory, as they were', async () => {
    for (const key of ['B', 'C', 'D', 'E'] as const) expect(await grantsOf(TENANTS[key], 'director'), key).toEqual(before[key].director);
  });

  it('touches no other role', async () => {
    for (const key of Object.keys(TENANTS) as Key[]) expect(await grantsOf(TENANTS[key], 'admin'), key).toEqual(before[key].admin);
  });

  it('adds nothing when it runs again', async () => {
    const once = await grantsOf(TENANTS.A, 'director');
    await runAsMigrator();
    expect(await grantsOf(TENANTS.A, 'director')).toEqual(once);
  });
});
