import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Migration 0130 says which round of an order each answer was to. Rows already there are read as answers to the round the order
 * is on, a tenant at a time, as a role without BYPASSRLS. A tenant outside the directory keeps NULL, which reads as current.
 */
const SERVICES_DIR = join(import.meta.dirname, '../../..');
const MIGRATION = '0130_acceptance_round.sql';

function collectMigrations(servicesDir: string): Array<{ id: string; path: string }> {
  const found: Array<{ id: string; path: string }> = [];
  for (const service of readdirSync(servicesDir)) {
    const dir = join(servicesDir, service, 'src/infrastructure/migrations');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) if (file.endsWith('.sql')) found.push({ id: file, path: join(dir, file) });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

const REACHED = '0a000000-0000-4000-8000-000000000130';
const OUTSIDE = '0e000000-0000-4000-8000-000000000130';
const ANYONE = '0f000000-0000-4000-8000-000000000130';
let postgres: StartedTestContainer | undefined;
let admin: Client;

async function plant(tenant: string, round: number): Promise<string> {
  const order = randomUUID();
  const vendor = randomUUID();
  await admin.query(`INSERT INTO procurement.vendors (tenant_id, id, name, code, status) VALUES ($1, $2, 'V', $3, 'active')`, [tenant, vendor, `V-${order.slice(0, 8)}`]);
  await admin.query(
    `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by, approval_round)
     VALUES ($1, $2, $3, $4, 'approved', 100, 0, 100, 'seed', $5)`,
    [tenant, order, `PO-${order.slice(0, 8)}`, vendor, round],
  );
  await admin.query(
    `INSERT INTO procurement.purchase_order_acceptances (tenant_id, id, purchase_order_id, vendor_id, decision, decided_by)
     VALUES ($1, $2, $3, $4, 'accepted', $5)`,
    [tenant, randomUUID(), order, vendor, ANYONE],
  );
  return order;
}

const roundOf = async (order: string): Promise<number | null> =>
  (await admin.query<{ approval_round: number | null }>(`SELECT approval_round FROM procurement.purchase_order_acceptances WHERE purchase_order_id = $1`, [order])).rows[0]!.approval_round;

let reached = '';
let outside = '';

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
  for (const { id, path } of all) if (id.localeCompare(MIGRATION) < 0) await admin.query(readFileSync(path, 'utf8'));

  for (const [tenant, slug] of [[REACHED, 't0130-a'], [OUTSIDE, 't0130-e']] as const) {
    await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, $2, 'https://t.example.test')`, [tenant, slug]);
  }
  reached = await plant(REACHED, 3);
  outside = await plant(OUTSIDE, 2);
  await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, 't0130-a', 't0130-a')`, [REACHED]);

  await admin.query(`CREATE ROLE t_migrator NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA procurement, tenancy TO t_migrator`);
  await admin.query(`GRANT SELECT ON tenancy.tenant_directory TO t_migrator`);
  for (const table of ['procurement.purchase_order_acceptances', 'procurement.purchase_orders']) await admin.query(`ALTER TABLE ${table} OWNER TO t_migrator`);
  await admin.query('BEGIN');
  await admin.query('SET LOCAL ROLE t_migrator');
  await admin.query(readFileSync(target.path, 'utf8'));
  await admin.query('COMMIT');
}, 600_000);

afterAll(async () => {
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

describe('migration 0130: an answer belongs to a round', () => {
  it('reads an answer already on file as one to the round its order is on', async () => {
    expect(await roundOf(reached)).toBe(3);
  });

  it('leaves a tenant outside the directory at NULL, which reads as current', async () => {
    expect(await roundOf(outside)).toBeNull();
  });
});
