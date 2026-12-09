import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ROLES } from '@cog/contracts';
import { seedDefaultRoles } from '../../src/application/authz.js';

/**
 * Migration 0120 gives an existing tenant's finance role `purchase_orders` and
 * `approve_po` (CF-RG-101), and only where the role is still as it was seeded.
 *
 * Its rows are FORCE RLS and the migrator holds no BYPASSRLS, so the migration
 * reaches them one tenant at a time through the tenant context. A superuser
 * would pass over that and prove nothing, so the file runs here as a role
 * without BYPASSRLS, holding only the privileges the migration uses, against
 * tenants seeded the way they were before the fix:
 *
 *   A  seeded, never edited                 → gets both, provisional
 *   B  seeded, then saved on Settings      → untouched (a confirmed grant)
 *   C  seeded, finance retired              → untouched
 *   D  finance saved with nothing ticked    → untouched (no grant at all)
 *   E  seeded, absent from tenant_directory → untouched (made before 0026)
 *
 * And the sibling path, `seedDefaultRoles`, which the platform console's
 * role-model repair runs against an existing tenant: it must not hand a saved
 * role the default grants either, or a repair would undo what 0120 leaves alone.
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const MIGRATION = '0120_finance_approves_orders.sql';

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
  A: '0a000000-0000-4000-8000-000000000120',
  B: '0b000000-0000-4000-8000-000000000120',
  C: '0c000000-0000-4000-8000-000000000120',
  D: '0d000000-0000-4000-8000-000000000120',
  E: '0e000000-0000-4000-8000-000000000120',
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
  // sorted here, not by the database's collation, so both sides of a comparison order alike
  return rows.map((r) => r.g).sort();
}

/** Every grant row of one tenant, as `role:kind:key:status`, sorted. */
async function allGrantsOf(tenantId: string): Promise<string[]> {
  const { rows } = await admin.query<{ g: string }>(
    `SELECT role_key || ':' || grant_kind || ':' || grant_key || ':' || status AS g FROM identity.role_grants WHERE tenant_id = $1`,
    [tenantId],
  );
  return rows.map((r) => r.g).sort();
}

const ADDED = ['action:approve_po:provisional', 'module:purchase_orders:provisional'];
const added = (grants: string[]): string[] => grants.filter((g) => /:(approve_po|purchase_orders):/.test(g));

/** Run the migration file the way the runner does — one transaction — as a role without BYPASSRLS. */
async function runAsMigrator(): Promise<void> {
  await admin.query('BEGIN');
  await admin.query('SET LOCAL ROLE t_migrator');
  await admin.query(migrationSql);
  await admin.query('COMMIT');
}

let before: Record<Key, { finance: string[]; proc: string[] }>;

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
  // The database as it stood before 0120: every earlier migration, nothing after it.
  for (const { id, path } of all) if (id.localeCompare(MIGRATION) < 0) await admin.query(readFileSync(path, 'utf8'));

  for (const [key, id] of Object.entries(TENANTS) as Array<[Key, string]>) {
    await inTenant(id, async () => {
      await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, $3, $4)`, [
        id,
        `t0120-${key.toLowerCase()}`,
        `Tenant ${key}`,
        `https://${key.toLowerCase()}.example`,
      ]);
      await seedDefaultRoles({ query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params)).rows });
      // the seed as it was before the fix: finance without the two grants
      await admin.query(
        `DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'finance' AND grant_key IN ('purchase_orders', 'approve_po')`,
        [id],
      );
    });
    if (key !== 'E') {
      await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, $2, $3)`, [id, `t0120-${key.toLowerCase()}`, `Tenant ${key}`]);
    }
  }
  // The superuser passes over RLS, so each of these names its tenant rather than trusting the context.
  await inTenant(TENANTS.B, () =>
    admin.query(
      `UPDATE identity.role_grants SET status = 'confirmed', set_by = 'owner', set_on = CURRENT_DATE WHERE tenant_id = $1 AND role_key = 'finance'`,
      [TENANTS.B],
    ),
  );
  await inTenant(TENANTS.C, () =>
    admin.query(`UPDATE identity.role_catalog SET retired_at = now() WHERE tenant_id = $1 AND role_key = 'finance'`, [TENANTS.C]),
  );
  await inTenant(TENANTS.D, () => admin.query(`DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'finance'`, [TENANTS.D]));

  // Only what the migration uses, and no BYPASSRLS: what `cog_migrator` meets.
  await admin.query(`CREATE ROLE t_migrator NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA identity, tenancy TO t_migrator`);
  await admin.query(`GRANT SELECT ON tenancy.tenant_directory TO t_migrator`);
  await admin.query(`GRANT SELECT, INSERT ON identity.role_catalog, identity.role_grants TO t_migrator`);

  before = {} as typeof before;
  for (const [key, id] of Object.entries(TENANTS) as Array<[Key, string]>) {
    before[key] = { finance: await grantsOf(id, 'finance'), proc: await grantsOf(id, 'proc') };
  }
  await runAsMigrator();
});

afterAll(async () => {
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

describe('migration 0120: finance reaches and approves the orders it is sent', () => {
  it('runs as a role that cannot bypass row level security', async () => {
    const { rows } = await admin.query<{ b: boolean; s: boolean }>(`SELECT rolbypassrls AS b, rolsuper AS s FROM pg_roles WHERE rolname = 't_migrator'`);
    expect(rows[0]).toEqual({ b: false, s: false });
  });

  it('seeds from defaults that carry the two grants (a stale contracts build would not, and prove nothing)', () => {
    const finance = DEFAULT_ROLES.find((r) => r.key === 'finance');
    expect(finance?.modules).toContain('purchase_orders');
    expect(finance?.actions).toContain('approve_po');
  });

  it('starts from the seed as it was: no tenant held the two grants', () => {
    for (const key of Object.keys(TENANTS) as Key[]) expect(added(before[key].finance), key).toEqual([]);
    expect(before.A.finance.length).toBeGreaterThan(0);
    expect(before.D.finance).toEqual([]);
  });

  it('gives a finance role nobody has edited both grants, as provisional, and nothing else', async () => {
    const after = await grantsOf(TENANTS.A, 'finance');
    expect(added(after)).toEqual(ADDED);
    expect(after.filter((g) => !ADDED.includes(g))).toEqual(before.A.finance);
  });

  it('leaves a saved, a retired and an emptied finance role, and a tenant outside the directory, as they were', async () => {
    for (const key of ['B', 'C', 'D', 'E'] as const) expect(await grantsOf(TENANTS[key], 'finance'), key).toEqual(before[key].finance);
  });

  it('touches no other role', async () => {
    for (const key of Object.keys(TENANTS) as Key[]) expect(await grantsOf(TENANTS[key], 'proc'), key).toEqual(before[key].proc);
  });

  it('adds nothing when it runs again', async () => {
    const once = await grantsOf(TENANTS.A, 'finance');
    await runAsMigrator();
    expect(await grantsOf(TENANTS.A, 'finance')).toEqual(once);
  });
});

describe('re-seeding an existing tenant leaves a saved role as it is', () => {
  // As the role without BYPASSRLS, through the tenant context, so the new INSERT ... RETURNING meets the policies.
  const reseed = async (tenantId: string): Promise<void> => {
    await admin.query('BEGIN');
    await admin.query('SET LOCAL ROLE t_migrator');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    await seedDefaultRoles({ query: async (sql: string, params?: readonly unknown[]) => (await admin.query(sql, params as unknown[])).rows });
    await admin.query('COMMIT');
  };

  it('adds no grant to any role of a tenant whose finance role was saved', async () => {
    const finance = await grantsOf(TENANTS.B, 'finance');
    expect(finance.length).toBeGreaterThan(0);
    expect(finance.every((g) => g.endsWith(':confirmed'))).toBe(true);
    expect(added(finance)).toEqual([]);
    const was = await allGrantsOf(TENANTS.B);
    await reseed(TENANTS.B);
    expect(await allGrantsOf(TENANTS.B)).toEqual(was);
  });

  it('adds no grant to any role of a tenant whose finance role was saved empty', async () => {
    expect(await grantsOf(TENANTS.D, 'finance')).toEqual([]);
    const was = await allGrantsOf(TENANTS.D);
    await reseed(TENANTS.D);
    expect(await allGrantsOf(TENANTS.D)).toEqual(was);
  });

  it('adds no grant to any role of a tenant whose finance role is retired', async () => {
    expect(added(await grantsOf(TENANTS.C, 'finance'))).toEqual([]);
    const was = await allGrantsOf(TENANTS.C);
    await reseed(TENANTS.C);
    expect(await allGrantsOf(TENANTS.C)).toEqual(was);
  });

  it('still restores, whole, a default role the tenant does not have', async () => {
    await admin.query(`DELETE FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = 'sales'`, [TENANTS.E]);
    expect(await grantsOf(TENANTS.E, 'sales')).toEqual([]);
    await reseed(TENANTS.E);
    const sales = DEFAULT_ROLES.find((r) => r.key === 'sales');
    if (sales === undefined) throw new Error('no sales default');
    const expected = [...sales.modules.map((m) => `module:${m}:provisional`), ...sales.actions.map((a) => `action:${a}:provisional`)].sort();
    expect(await grantsOf(TENANTS.E, 'sales')).toEqual(expected);
  });
});
