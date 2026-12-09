import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ROLES } from '@cog/contracts';
import { seedDefaultRoles } from '../../src/application/authz.js';

/**
 * Migration 0124 moves an existing tenant's default roles to the grants that follow each role's job (N-06), and adds
 * the administrator's `create_po` (N-05) and finance's `view_analytics` (CF-RG-79) — only where a role is still as it
 * was seeded: the same rule, and the same reasons, as 0120 and 0121.
 *
 * The rows are FORCE RLS and the migrator holds no BYPASSRLS, so the file runs here as a role without BYPASSRLS,
 * holding only what the migration uses, against tenants seeded the way they were before the change:
 *
 *   A  seeded, never edited                      → every change made
 *   B  seeded, then every role saved on Settings → untouched (confirmed grants)
 *   C  seeded, sales retired                     → sales untouched, the rest changed
 *   D  sales saved with nothing ticked           → sales untouched, the rest changed
 *   E  seeded, absent from tenant_directory      → untouched
 *   F  seeded from today's defaults              → the oracle: A after 0124 holds exactly F's grants, role by role
 *                                                  (an answer the migration's own lists cannot have written)
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const MIGRATION = '0124_role_defaults_by_job.sql';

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
  A: '0a000000-0000-4000-8000-000000000124',
  B: '0b000000-0000-4000-8000-000000000124',
  C: '0c000000-0000-4000-8000-000000000124',
  D: '0d000000-0000-4000-8000-000000000124',
  E: '0e000000-0000-4000-8000-000000000124',
} as const;
const FRESH = '0f000000-0000-4000-8000-000000000124';
type Key = keyof typeof TENANTS;
const ROLES = ['admin', 'finance', 'site', 'engineer', 'sales', 'designer', 'proc', 'manager'] as const;

/** What 0124 adds and removes, per role, as `kind:key`. */
const ADDS: Record<string, string[]> = {
  admin: ['action:create_po'],
  finance: ['action:view_analytics'],
  site: ['module:purchase_orders'],
  engineer: ['module:purchase_orders'],
};
const REMOVES: Record<string, string[]> = {
  site: ['module:crm'],
  engineer: ['module:crm'],
  sales: ['boq', 'change_orders', 'client_billing', 'design_build', 'documents', 'inventory', 'project_team', 'site_controls'].map((m) => `module:${m}`),
  designer: ['module:inventory', 'module:site_controls'],
};

let postgres: StartedTestContainer | undefined;
let admin: Client;
let migrationSql = '';

async function inTenant(tenantId: string, fn: () => Promise<unknown>): Promise<void> {
  await admin.query('BEGIN');
  await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
  await fn();
  await admin.query('COMMIT');
}

/** Every grant of one role in one tenant, as `kind:key`, read as the superuser. */
async function grantsOf(tenantId: string, role: string): Promise<string[]> {
  const { rows } = await admin.query<{ g: string }>(
    `SELECT grant_kind || ':' || grant_key AS g FROM identity.role_grants WHERE tenant_id = $1 AND role_key = $2`,
    [tenantId, role],
  );
  return rows.map((r) => r.g).sort();
}

/** Run the migration file the way the runner does — one transaction — as a role without BYPASSRLS. */
async function runAsMigrator(): Promise<void> {
  await admin.query('BEGIN');
  await admin.query('SET LOCAL ROLE t_migrator');
  await admin.query(migrationSql);
  await admin.query('COMMIT');
}

let before: Record<Key, Record<string, string[]>>;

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
  // The database as it stood before 0124: every earlier migration, nothing after it.
  for (const { id, path } of all) if (id.localeCompare(MIGRATION) < 0) await admin.query(readFileSync(path, 'utf8'));

  for (const [key, id] of Object.entries(TENANTS) as Array<[Key, string]>) {
    await inTenant(id, async () => {
      await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, $3, $4)`, [
        id,
        `t0124-${key.toLowerCase()}`,
        `Tenant ${key}`,
        `https://${key.toLowerCase()}.example`,
      ]);
      await seedDefaultRoles({ query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params)).rows });
      // the seed as it was before 0124: what it adds taken away, what it removes put back
      for (const [role, grants] of Object.entries(ADDS)) {
        for (const g of grants) {
          const [kind, grantKey] = g.split(':');
          await admin.query(`DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = $2 AND grant_kind = $3 AND grant_key = $4`, [id, role, kind, grantKey]);
        }
      }
      for (const [role, grants] of Object.entries(REMOVES)) {
        for (const g of grants) {
          const [kind, grantKey] = g.split(':');
          await admin.query(
            `INSERT INTO identity.role_grants (tenant_id, id, role_key, grant_kind, grant_key) VALUES ($1, gen_random_uuid(), $2, $3, $4)`,
            [id, role, kind, grantKey],
          );
        }
      }
    });
    if (key !== 'E') {
      await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, $2, $3)`, [id, `t0124-${key.toLowerCase()}`, `Tenant ${key}`]);
    }
  }
  // F: a tenant provisioned today, its roles straight from `DEFAULT_ROLES` (no before-0124 rebuild)
  await inTenant(FRESH, async () => {
    await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, 't0124-f', 'Tenant F', 'https://f.example')`, [FRESH]);
    await seedDefaultRoles({ query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params)).rows });
  });
  await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, 't0124-f', 'Tenant F')`, [FRESH]);
  // The superuser passes over RLS, so each of these names its tenant rather than trusting the context.
  await inTenant(TENANTS.B, () =>
    admin.query(`UPDATE identity.role_grants SET status = 'confirmed', set_by = 'owner', set_on = CURRENT_DATE WHERE tenant_id = $1`, [TENANTS.B]),
  );
  await inTenant(TENANTS.C, () =>
    admin.query(`UPDATE identity.role_catalog SET retired_at = now() WHERE tenant_id = $1 AND role_key = 'sales'`, [TENANTS.C]),
  );
  await inTenant(TENANTS.D, () => admin.query(`DELETE FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'sales'`, [TENANTS.D]));

  // Only what the migration uses, and no BYPASSRLS: what `cog_migrator` meets.
  await admin.query(`CREATE ROLE t_migrator NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA identity, tenancy TO t_migrator`);
  await admin.query(`GRANT SELECT ON tenancy.tenant_directory TO t_migrator`);
  await admin.query(`GRANT SELECT, INSERT, DELETE ON identity.role_catalog, identity.role_grants TO t_migrator`);

  before = {} as typeof before;
  for (const [key, id] of Object.entries(TENANTS) as Array<[Key, string]>) {
    before[key] = {};
    for (const role of ROLES) before[key][role] = await grantsOf(id, role);
  }
  await runAsMigrator();
});

afterAll(async () => {
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

/** A role's grants as 0124 leaves a seeded one: its adds made, its removals gone. */
function moved(role: string, grants: readonly string[]): string[] {
  const out = grants.filter((g) => !(REMOVES[role] ?? []).includes(g));
  for (const g of ADDS[role] ?? []) if (!out.includes(g)) out.push(g);
  return out.sort();
}

describe('migration 0124: the default roles follow their jobs', () => {
  it('runs as a role that cannot bypass row level security', async () => {
    const { rows } = await admin.query<{ b: boolean; s: boolean }>(`SELECT rolbypassrls AS b, rolsuper AS s FROM pg_roles WHERE rolname = 't_migrator'`);
    expect(rows[0]).toEqual({ b: false, s: false });
  });

  it('matches the defaults a new tenant is given (a stale contracts build would not, and prove nothing)', () => {
    const of = (key: string) => DEFAULT_ROLES.find((r) => r.key === key);
    expect(of('admin')?.actions).toContain('create_po');
    expect(of('finance')?.actions).toContain('view_analytics');
    expect([...(of('sales')?.modules ?? [])].sort()).toEqual(['crm', 'dashboard', 'estimation']);
    for (const role of ['site', 'engineer'] as const) {
      expect(of(role)?.modules).toContain('purchase_orders');
      expect(of(role)?.modules).not.toContain('crm');
    }
    for (const m of ['inventory', 'site_controls'] as const) expect(of('designer')?.modules).not.toContain(m);
    expect(of('designer')?.modules).toContain('client_billing');
  });

  it('starts from the seed as it was: the old grants, none of the new', () => {
    expect(before.A['sales']).toContain('module:inventory');
    expect(before.A['site']).toContain('module:crm');
    expect(before.A['admin']).not.toContain('action:create_po');
    expect(before.A['finance']).not.toContain('action:view_analytics');
  });

  it('moves every role nobody has edited, and leaves the roles it does not name alone', async () => {
    for (const role of ROLES) expect(await grantsOf(TENANTS.A, role), role).toEqual(moved(role, before.A[role] ?? []));
    // proc and manager are not named: as they were
    for (const role of ['proc', 'manager'] as const) expect(await grantsOf(TENANTS.A, role), role).toEqual(before.A[role]);
  });

  it("leaves every role nobody edited holding exactly what a tenant provisioned today is given", async () => {
    for (const role of ROLES) expect(await grantsOf(TENANTS.A, role), role).toEqual(await grantsOf(FRESH, role));
  });

  it('gives a new grant as provisional, like the rest of the seed', async () => {
    const { rows } = await admin.query<{ status: string }>(
      `SELECT status FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'admin' AND grant_key = 'create_po'`,
      [TENANTS.A],
    );
    expect(rows).toEqual([{ status: 'provisional' }]);
  });

  it('leaves saved roles, a retired role, an emptied role and a tenant outside the directory as they were', async () => {
    for (const role of ROLES) {
      expect(await grantsOf(TENANTS.B, role), `B ${role}`).toEqual(before.B[role]);
      expect(await grantsOf(TENANTS.E, role), `E ${role}`).toEqual(before.E[role]);
    }
    expect(await grantsOf(TENANTS.C, 'sales'), 'C sales').toEqual(before.C['sales']);
    expect(await grantsOf(TENANTS.D, 'sales'), 'D sales').toEqual([]);
    // the other roles of C and D were seeded and unedited: moved
    for (const key of ['C', 'D'] as const) {
      for (const role of ['admin', 'site', 'designer'] as const) expect(await grantsOf(TENANTS[key], role), `${key} ${role}`).toEqual(moved(role, before[key][role] ?? []));
    }
  });

  it('changes nothing when it runs again', async () => {
    const once: Record<string, string[]> = {};
    for (const role of ROLES) once[role] = await grantsOf(TENANTS.A, role);
    await runAsMigrator();
    for (const role of ROLES) expect(await grantsOf(TENANTS.A, role), role).toEqual(once[role]);
  });
});
