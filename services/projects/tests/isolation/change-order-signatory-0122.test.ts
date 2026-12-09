import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Migration 0122 adds `signed_by` to a variation and copies the typed signatory into it for every decision already
 * recorded (RPT-C-28): from here on `decided_by` is the principal who recorded a decision, and `signed_by` the
 * signatory named on it. A decision made before carries the typed name in both, because who recorded it was never kept.
 *
 * `projects.change_orders` is FORCE RLS and the migrator holds no BYPASSRLS, so the copy runs one tenant at a time
 * through the tenant context; a plain UPDATE would touch no row (identity 0120, and the 0101 backfill that did exactly
 * that). The file runs here as a role without BYPASSRLS that owns the table, as `cog_migrator` does:
 *
 *   A  in tenant_directory: an approved and a rejected variation, a draft
 *   E  absent from tenant_directory: an approved variation
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const MIGRATION = '0122_change_order_signatory.sql';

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

const A = '0a000000-0000-4000-8000-000000000122';
const E = '0e000000-0000-4000-8000-000000000122';
const CO = {
  approved: 'c0000001-0000-4000-8000-000000000122',
  rejected: 'c0000002-0000-4000-8000-000000000122',
  draft: 'c0000003-0000-4000-8000-000000000122',
  outside: 'c0000004-0000-4000-8000-000000000122',
} as const;

let postgres: StartedTestContainer | undefined;
let admin: Client;

async function inTenant(tenantId: string, fn: () => Promise<unknown>): Promise<void> {
  await admin.query('BEGIN');
  await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
  await fn();
  await admin.query('COMMIT');
}

async function row(id: string): Promise<{ decided_by: string | null; signed_by: string | null; state: string }> {
  const { rows } = await admin.query<{ decided_by: string | null; signed_by: string | null; state: string }>(
    `SELECT decided_by, signed_by, state FROM projects.change_orders WHERE id = $1`,
    [id],
  );
  if (rows[0] === undefined) throw new Error(`no variation ${id}`);
  return rows[0];
}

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
  // The database as it stood before 0122: every earlier migration, nothing after it.
  for (const { id, path } of all) if (id.localeCompare(MIGRATION) < 0) await admin.query(readFileSync(path, 'utf8'));

  for (const [tenant, slug] of [[A, 't0122-a'], [E, 't0122-e']] as const) {
    const principal = tenant.replace(/^0./, 'f1');
    const project = tenant.replace(/^0./, 'f2');
    // The superuser passes over RLS, so each statement names its tenant rather than trusting the context.
    await inTenant(tenant, async () => {
      await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, $3, $4)`, [tenant, slug, slug, `https://${slug}.example`]);
      await admin.query(`INSERT INTO identity.principals (tenant_id, id, kind, external_id, email) VALUES ($1, $2, 'staff', $3, $3)`, [
        tenant,
        principal,
        `staff@${slug}.example`,
      ]);
      await admin.query(`INSERT INTO projects.projects (tenant_id, id, code, name, client_name) VALUES ($1, $2, 'P1', 'Office fit-out', 'A client')`, [
        tenant,
        project,
      ]);
      const variation = (id: string, number: string, state: string, decidedBy: string | null) =>
        admin.query(
          `INSERT INTO projects.change_orders (tenant_id, id, project_id, number, title, cost_impact, state, decided_by, decided_at, created_by)
           VALUES ($1, $2, $3, $4, 'Additional scope', 5000000, $5, $6, CASE WHEN $6::text IS NULL THEN NULL ELSE now() END, $7)`,
          [tenant, id, project, number, state, decidedBy, principal],
        );
      if (tenant === A) {
        await variation(CO.approved, 'CO-01', 'client_approved', 'Client PM, by email');
        await variation(CO.rejected, 'CO-02', 'client_rejected', 'Facilities head');
        await variation(CO.draft, 'CO-03', 'draft', null);
      } else {
        await variation(CO.outside, 'CO-01', 'client_approved', 'Outside the directory');
      }
    });
  }
  await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, 't0122-a', 't0122-a')`, [A]);

  // Owns the table, as `cog_migrator` does, and cannot bypass row level security: FORCE applies to it.
  await admin.query(`CREATE ROLE t_migrator NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA projects, tenancy TO t_migrator`);
  await admin.query(`GRANT SELECT ON tenancy.tenant_directory TO t_migrator`);
  await admin.query(`ALTER TABLE projects.change_orders OWNER TO t_migrator`);

  await admin.query('BEGIN');
  await admin.query('SET LOCAL ROLE t_migrator');
  await admin.query(readFileSync(target.path, 'utf8'));
  await admin.query('COMMIT');
});

afterAll(async () => {
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

describe('migration 0122: a variation names its signatory apart from who recorded it', () => {
  it('runs as a role that cannot bypass row level security, on a table that forces it', async () => {
    const role = await admin.query<{ b: boolean; s: boolean }>(`SELECT rolbypassrls AS b, rolsuper AS s FROM pg_roles WHERE rolname = 't_migrator'`);
    expect(role.rows[0]).toEqual({ b: false, s: false });
    const table = await admin.query<{ f: boolean }>(`SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = 'projects.change_orders'::regclass`);
    expect(table.rows[0]).toEqual({ f: true });
  });

  it('copies the typed signatory of every recorded decision into signed_by, keeping decided_by as it was', async () => {
    expect(await row(CO.approved)).toEqual({ decided_by: 'Client PM, by email', signed_by: 'Client PM, by email', state: 'client_approved' });
    expect(await row(CO.rejected)).toEqual({ decided_by: 'Facilities head', signed_by: 'Facilities head', state: 'client_rejected' });
  });

  it('leaves an undecided variation without a signatory', async () => {
    expect(await row(CO.draft)).toEqual({ decided_by: null, signed_by: null, state: 'draft' });
  });

  it('reaches only the tenants in the directory, one at a time', async () => {
    expect((await row(CO.outside)).signed_by).toBeNull();
  });
});
