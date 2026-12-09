import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ROLES } from '@cog/contracts';
import { seedDefaultRoles } from '../../src/application/authz.js';

/**
 * Migration 0125 gives `see_all_projects` (ADR-0018) to every unretired role of every tenant that already exists, so
 * scoping staff to their projects takes nothing away on the day it runs: no tenant had recorded a team member before.
 *
 * Run as a role without BYPASSRLS, holding only what the migration uses, against tenants as they stood before it:
 *
 *   A  seeded, never edited                 → every role gets it
 *   B  seeded, every role saved (confirmed) → every role gets it; the confirmed grants stay confirmed
 *   C  seeded, sales retired                → sales does not; the rest do
 *   D  seeded, plus a custom role           → the custom role gets it too
 *   E  seeded, absent from tenant_directory → untouched
 *   F  provisioned after it                 → today's defaults: the project manager, site, engineer and designer
 *                                             without it, every other default role with it
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const MIGRATION = '0125_see_all_projects.sql';
const ACTION = 'action:see_all_projects';
const SCOPED: readonly string[] = ['manager', 'site', 'engineer', 'designer'];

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
  A: '0a000000-0000-4000-8000-000000000125',
  B: '0b000000-0000-4000-8000-000000000125',
  C: '0c000000-0000-4000-8000-000000000125',
  D: '0d000000-0000-4000-8000-000000000125',
  E: '0e000000-0000-4000-8000-000000000125',
} as const;
const FRESH = '0f000000-0000-4000-8000-000000000125';
type Key = keyof typeof TENANTS;
const ROLES = DEFAULT_ROLES.map((r) => r.key);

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

const seed = (): Promise<void> =>
  seedDefaultRoles({ query: async (sql: string, params?: unknown[]) => (await admin.query(sql, params)).rows });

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
  // The database as it stood before 0125: every earlier migration, nothing after it.
  for (const { id, path } of all) if (id.localeCompare(MIGRATION) < 0) await admin.query(readFileSync(path, 'utf8'));

  for (const [key, id] of Object.entries(TENANTS) as Array<[Key, string]>) {
    await inTenant(id, async () => {
      await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, $3, $4)`, [
        id,
        `t0125-${key.toLowerCase()}`,
        `Tenant ${key}`,
        `https://${key.toLowerCase()}.example`,
      ]);
      await seed();
      // the seed as it was before 0125: the action did not exist
      await admin.query(`DELETE FROM identity.role_grants WHERE tenant_id = $1 AND grant_kind = 'action' AND grant_key = 'see_all_projects'`, [id]);
    });
    if (key !== 'E') {
      await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, $2, $3)`, [id, `t0125-${key.toLowerCase()}`, `Tenant ${key}`]);
    }
  }
  // The superuser passes over RLS, so each of these names its tenant rather than trusting the context.
  await inTenant(TENANTS.B, () =>
    admin.query(`UPDATE identity.role_grants SET status = 'confirmed', set_by = 'owner', set_on = CURRENT_DATE WHERE tenant_id = $1`, [TENANTS.B]),
  );
  await inTenant(TENANTS.C, () =>
    admin.query(`UPDATE identity.role_catalog SET retired_at = now() WHERE tenant_id = $1 AND role_key = 'sales'`, [TENANTS.C]),
  );
  await inTenant(TENANTS.D, async () => {
    await admin.query(`INSERT INTO identity.role_catalog (tenant_id, role_key, label) VALUES ($1, 'site_lead', 'Site lead')`, [TENANTS.D]);
    await admin.query(
      `INSERT INTO identity.role_grants (tenant_id, id, role_key, grant_kind, grant_key, status, set_by, set_on)
       VALUES ($1, gen_random_uuid(), 'site_lead', 'module', 'operations', 'confirmed', 'owner', CURRENT_DATE)`,
      [TENANTS.D],
    );
  });
  // F: provisioned after the migration ran, from today's defaults (it is not in the directory when 0125 runs)
  await inTenant(FRESH, async () => {
    await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, 't0125-f', 'Tenant F', 'https://f.example')`, [FRESH]);
    await seed();
  });

  // Only what the migration uses, and no BYPASSRLS: what `cog_migrator` meets.
  await admin.query(`CREATE ROLE t_migrator NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA identity, tenancy TO t_migrator`);
  await admin.query(`GRANT SELECT ON tenancy.tenant_directory TO t_migrator`);
  await admin.query(`GRANT SELECT, INSERT ON identity.role_catalog, identity.role_grants TO t_migrator`);

  before = {} as typeof before;
  for (const [key, id] of Object.entries(TENANTS) as Array<[Key, string]>) {
    before[key] = {};
    for (const role of [...ROLES, 'site_lead']) before[key][role] = await grantsOf(id, role);
  }
  await runAsMigrator();
});

afterAll(async () => {
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

const plus = (grants: readonly string[] | undefined): string[] => [...(grants ?? []), ACTION].sort();

describe('migration 0125: every role that already exists keeps every project', () => {
  it('runs as a role that cannot bypass row level security', async () => {
    const { rows } = await admin.query<{ b: boolean; s: boolean }>(`SELECT rolbypassrls AS b, rolsuper AS s FROM pg_roles WHERE rolname = 't_migrator'`);
    expect(rows[0]).toEqual({ b: false, s: false });
  });

  it('starts from tenants where no role holds the action', () => {
    for (const role of ROLES) expect(before.A[role], role).not.toContain(ACTION);
    expect(before.A['site']?.length, 'site has grants of its own').toBeGreaterThan(0);
  });

  it('gives it to every role of an unedited tenant, and changes nothing else', async () => {
    for (const role of ROLES) expect(await grantsOf(TENANTS.A, role), role).toEqual(plus(before.A[role]));
  });

  it('gives it to saved roles too, leaving their confirmed grants confirmed and the new one provisional', async () => {
    for (const role of ROLES) expect(await grantsOf(TENANTS.B, role), role).toEqual(plus(before.B[role]));
    const { rows } = await admin.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM identity.role_grants WHERE tenant_id = $1 GROUP BY status ORDER BY status`,
      [TENANTS.B],
    );
    const confirmed = ROLES.reduce((n, role) => n + (before.B[role]?.length ?? 0), 0);
    expect(rows).toEqual([
      { status: 'confirmed', n: confirmed },
      { status: 'provisional', n: ROLES.length },
    ]);
  });

  it('skips a retired role, and covers a custom one', async () => {
    expect(await grantsOf(TENANTS.C, 'sales')).toEqual(before.C['sales']);
    for (const role of ROLES.filter((r) => r !== 'sales')) expect(await grantsOf(TENANTS.C, role), role).toEqual(plus(before.C[role]));
    expect(await grantsOf(TENANTS.D, 'site_lead')).toEqual(['module:operations', ACTION].sort());
  });

  it('leaves a tenant outside the directory as it was', async () => {
    for (const role of ROLES) expect(await grantsOf(TENANTS.E, role), role).toEqual(before.E[role]);
  });

  it('leaves a tenant provisioned afterwards with the scoped defaults', async () => {
    for (const role of ROLES) {
      const has = (await grantsOf(FRESH, role)).includes(ACTION);
      expect(has, role).toBe(!SCOPED.includes(role));
    }
  });
});
