import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalUnit } from '@cog/contracts';

/**
 * Migrations 0154 (projects), 0155 (procurement) and 0156 (siteops) respell the units already stored the way the contract's
 * `canonicalUnit` reads a typed one (D-17): "sq.ft" and "SFT" are `sqft`, "Sq. Mtr" is `sqm`, and a unit not on the list,
 * "bags", is left as stored. Every table the three files respell is read here, and what each row should read is what
 * `canonicalUnit` makes of the stored text: the contract reading a typed unit is the oracle, not a list written here.
 *
 * The three tables are FORCE RLS and the migrator holds no BYPASSRLS, so each file runs one tenant at a time through the
 * tenant context; a plain UPDATE would touch no row. The files run here as a role without BYPASSRLS that owns the tables,
 * as `cog_migrator` does, as in `change-order-signatory-0122.test.ts`:
 *
 *   A  in tenant_directory: its units respelled
 *   E  absent from tenant_directory: left alone, as every job leaves a tenant not in the directory
 *
 * A respelling is not an edit, so a row's `version` stays.
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const FILES = ['0154_unit_spellings.sql', '0155_unit_spellings.sql', '0156_unit_spellings.sql'];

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

const A = '0a000000-0000-4000-8000-000000000154';
const E = '0e000000-0000-4000-8000-000000000154';
/** The units each tenant stores, in this order, on every table: a no-break space among them, which JavaScript's `\s` strips. */
const TYPED = ['sq.ft', 'SFT', 'Sq. Mtr', 'Nos.', 'bags', 'sqft', 'Sq\u00a0ft'];
const READ_AS = TYPED.map(canonicalUnit);
const TABLES = [
  ['projects.boq_items', 'item_no'],
  ['projects.estimation_items', 'item_name'],
  ['projects.takeoff_items', 'measured_micros'],
  ['procurement.rate_contract_items', 'description'],
  ['procurement.stock_items', 'name'],
  ['siteops.measurement_records', 'measured_micros'],
] as const;

let postgres: StartedTestContainer | undefined;
let admin: Client;

async function inTenant(tenantId: string, fn: () => Promise<unknown>): Promise<void> {
  await admin.query('BEGIN');
  await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
  await fn();
  await admin.query('COMMIT');
}

/** Each table's units for a tenant, in the order the rows were written (each table's ordering column holds the index). */
async function units(tenant: string): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const [table, order] of TABLES) {
    const { rows } = await admin.query<{ uom: string }>(`SELECT uom FROM ${table} WHERE tenant_id = $1 ORDER BY ${order}`, [tenant]);
    out[table] = rows.map((r) => r.uom);
  }
  return out;
}

const each = (list: readonly string[]): Record<string, readonly string[]> => Object.fromEntries(TABLES.map(([table]) => [table, list]));

async function stockVersions(tenant: string): Promise<number[]> {
  const { rows } = await admin.query<{ version: number }>(`SELECT version FROM procurement.stock_items WHERE tenant_id = $1 ORDER BY name`, [tenant]);
  return rows.map((r) => r.version);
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
  const targets = FILES.map((file) => {
    const found = all.find((m) => m.id === file);
    if (found === undefined) throw new Error(`${file} not found`);
    return found;
  });
  // The database as it stood before 0154: every earlier migration, nothing after it.
  for (const { id, path } of all) if (id.localeCompare(FILES[0] ?? '') < 0) await admin.query(readFileSync(path, 'utf8'));

  for (const [tenant, slug] of [[A, 't0154-a'], [E, 't0154-e']] as const) {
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
      const sheet = tenant.replace(/^0./, 'f3');
      const vendor = tenant.replace(/^0./, 'f4');
      const contract = tenant.replace(/^0./, 'f5');
      await admin.query(`INSERT INTO projects.takeoff_sheets (tenant_id, id, project_id, title, created_by) VALUES ($1, $2, $3, 'Level 1', $4)`, [
        tenant,
        sheet,
        project,
        principal,
      ]);
      await admin.query(`INSERT INTO procurement.vendors (tenant_id, id, name, code) VALUES ($1, $2, 'Kaveri Buildcon', 'KAV')`, [tenant, vendor]);
      await admin.query(
        `INSERT INTO procurement.rate_contracts (tenant_id, id, vendor_id, number, title) VALUES ($1, $2, $3, 'RC-1', 'Ceilings')`,
        [tenant, contract, vendor],
      );
      for (const [i, uom] of TYPED.entries()) {
        const n = String(i + 1).padStart(2, '0');
        await admin.query(
          `INSERT INTO projects.estimation_items (tenant_id, id, item_name, uom, base_rate, created_by) VALUES ($1, gen_random_uuid(), $2, $3, 1000, $4)`,
          [tenant, `Item ${n}`, uom, principal],
        );
        await admin.query(
          `INSERT INTO projects.takeoff_items (tenant_id, id, sheet_id, description, uom, measured_micros) VALUES ($1, gen_random_uuid(), $2, $3, $4, $5)`,
          [tenant, sheet, `Measured ${n}`, uom, (i + 1) * 1_000_000],
        );
        await admin.query(
          `INSERT INTO procurement.rate_contract_items (tenant_id, id, contract_id, vendor_id, trade_code, description, uom, contract_rate, valid_from, valid_to)
           VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, $6, 1000, '2026-04-01', '2027-03-31')`,
          // a trade of its own each: one vendor's agreed rates for one trade may not overlap in time
          [tenant, contract, vendor, `T${n}`, `Line ${n}`, uom],
        );
        const line = await admin.query<{ id: string }>(
          `INSERT INTO projects.boq_items (tenant_id, id, project_id, item_no, description, uom, quantity_micros, rate)
           VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, 1000000, 10000) RETURNING id`,
          [tenant, project, i + 1, `Line ${String(i + 1)}`, uom],
        );
        await admin.query(`INSERT INTO procurement.stock_items (tenant_id, id, name, uom) VALUES ($1, gen_random_uuid(), $2, $3)`, [
          tenant,
          `Item ${String(i + 1).padStart(2, '0')}`,
          uom,
        ]);
        await admin.query(
          `INSERT INTO siteops.measurement_records
             (tenant_id, id, project_id, boq_item_id, description, measured_micros, uom, signed_by_client, signed_by_site, measured_on)
           VALUES ($1, gen_random_uuid(), $2, $3, $4, $5, $6, 'Client PM', $7, '2026-09-01')`,
          [tenant, project, line.rows[0]?.id, `Measured ${String(i + 1)}`, (i + 1) * 1_000_000, uom, principal],
        );
      }
    });
  }
  await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, 't0154-a', 't0154-a')`, [A]);

  // Owns the tables, as `cog_migrator` does, and cannot bypass row level security: FORCE applies to it.
  await admin.query(`CREATE ROLE t_migrator NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA projects, procurement, siteops, tenancy TO t_migrator`);
  await admin.query(`GRANT SELECT ON tenancy.tenant_directory TO t_migrator`);
  // and nothing on the database: TEMPORARY is revoked from PUBLIC (tenancy 0002), so a file that needed a temporary table
  // fails here, as it would for a migrator that does not own the database
  await admin.query(`REVOKE TEMPORARY ON DATABASE cog FROM PUBLIC`);
  // the app roles, as `cog_migrator` holds them (`scripts/migrator-bootstrap.mjs`): `app_runtime` may run the job's list of
  // tenants, `tenancy.tenant_ids_for_jobs()`, which each file walks
  await admin.query(`GRANT app_runtime TO t_migrator`);
  for (const [table] of TABLES) await admin.query(`ALTER TABLE ${table} OWNER TO t_migrator`);

  for (const { path } of targets) {
    await admin.query('BEGIN');
    await admin.query('SET LOCAL ROLE t_migrator');
    await admin.query(readFileSync(path, 'utf8'));
    await admin.query('COMMIT');
  }
});

afterAll(async () => {
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

describe('0154–0156: the units already stored, in their one spelling (D-17)', () => {
  it("respells every table's units the way a typed one is read, and leaves a unit not on the list as stored", async () => {
    // the oracle's own answer, so a list here cannot drift from it: "sq.ft", "SFT" and the no-break space are one unit
    expect(READ_AS).toEqual(['sqft', 'sqft', 'sqm', 'nos', 'bags', 'sqft', 'sqft']);
    expect(await units(A)).toEqual(each(READ_AS));
  });

  it('is not an edit: a row keeps its version', async () => {
    expect(await stockVersions(A)).toEqual(TYPED.map(() => 1));
  });

  it('leaves a tenant outside the directory exactly as it was', async () => {
    expect(await units(E)).toEqual(each(TYPED));
  });

  it('runs again over its own result and changes nothing', async () => {
    const before = await units(A);
    const all = collectMigrations(SERVICES_DIR);
    for (const file of FILES) {
      const path = all.find((m) => m.id === file)?.path ?? '';
      await admin.query('BEGIN');
      await admin.query('SET LOCAL ROLE t_migrator');
      await admin.query(readFileSync(path, 'utf8'));
      await admin.query('COMMIT');
    }
    expect(await units(A)).toEqual(before);
  });
});
