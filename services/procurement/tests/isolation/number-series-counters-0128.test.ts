import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { allocateNumber } from '../../src/application/number-series.js';

/**
 * Migration 0128 gives a series a counter for each financial year, starting each from the highest number actually issued in
 * that year. `number_series` knows only the last year it was used in, so a tenant with documents already issued is the case
 * that can go wrong: handed a number it has issued, refused on every retry, for good. Each tenant here starts from one way
 * of getting there under the old code, and then allocates for real:
 *
 *   JAMMED   a voucher dated next year moved the row there, and this year's are stuck behind it
 *   TWO      documents in two years, the row knowing only the later one
 *   BACKDATE a document dated last year moved the row back, with this year's already issued
 *   SPELLED  the year's spelling changed part way, restarting the old counter
 *   OFF      a provisional statutory series that 0099 never reached, as it matched no row on a populated database
 *   SAVED    the same, but a format somebody saved: theirs to keep
 *   ORDERS   a purchase order series that restarts, and one invoice series
 *   SPELLS   a number spelling another year than its date, each short spelling, and an invoice number spelling no year
 *   STUCK    jammed, and the only way out was turning restart off: its `last_number` is stale, with restart off
 *   AHEAD    running as one counter, with a document dated next year: restart turned on later must not meet it
 *   ODD      numbers that are not the series': too long to be one, typed by hand, and a mistyped year
 *   ROOMY    a statutory series past what it pads to, which is still its own number
 *   OUTSIDE  not in the directory, which the file does not reach
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');
const MIGRATION = '0128_number_series_counters.sql';

function collectMigrations(servicesDir: string): Array<{ id: string; path: string }> {
  const found: Array<{ id: string; path: string }> = [];
  for (const service of readdirSync(servicesDir)) {
    const dir = join(servicesDir, service, 'src/infrastructure/migrations');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) if (file.endsWith('.sql')) found.push({ id: file, path: join(dir, file) });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id));
}

const tenantOf = (n: number): string => `0a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const JAMMED = tenantOf(1);
const TWO = tenantOf(2);
const BACKDATE = tenantOf(3);
const SPELLED = tenantOf(4);
const OFF = tenantOf(5);
const SAVED = tenantOf(6);
const ORDERS = tenantOf(7);
const OUTSIDE = tenantOf(8);
const SPELLS = tenantOf(9);
const STUCK = tenantOf(10);
const AHEAD = tenantOf(11);
const ODD = tenantOf(12);
const ROOMY = tenantOf(13);
const IN_DIRECTORY = [JAMMED, TWO, BACKDATE, SPELLED, OFF, SAVED, ORDERS, SPELLS, STUCK, AHEAD, ODD, ROOMY];
const ANYONE = '0f000000-0000-4000-8000-000000000128';

let postgres: StartedTestContainer | undefined;
let admin: Client;

/** Planted with foreign keys off: these rows are about their numbers and dates, and every CHECK on them still holds. */
async function voucher(tenant: string, number: string, paidOn: string): Promise<void> {
  await admin.query(
    `INSERT INTO finance.vendor_payments (tenant_id, id, number, kind, purchase_order_id, vendor_id, payee_name, paid_on,
       gross_amount, taxable_amount, gst_amount, tds_reason, net_paid, provisional, created_by)
     VALUES ($1, $2, $3, 'retention_release', $4, $4, 'Payee', $5, 100, 0, 0, 'retention_release', 100, true, $4)`,
    [tenant, randomUUID(), number, ANYONE, paidOn],
  );
}

async function invoice(tenant: string, number: string, dated: string): Promise<void> {
  await admin.query(
    `INSERT INTO finance.client_invoices (tenant_id, id, number, project_id, project_code, client_name, invoice_date, expected_on,
       supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, igst, total, provisional, created_by)
     VALUES ($1, $2, $3, $4, 'P1', 'Client', $5, $5, '29', '27', 'inter_state', 100, 1800, 18, 118, true, $4)`,
    [tenant, randomUUID(), number, ANYONE, dated],
  );
}

async function series(tenant: string, module: string, lastNumber: number, seriesFy: string | null, extra: { reset?: boolean; status?: string; padding?: number } = {}): Promise<void> {
  await admin.query(
    `INSERT INTO procurement.number_series (tenant_id, module_type, prefix, separator, include_fy, reset_each_fy, last_number, series_fy, status, set_by, set_on, padding)
     VALUES ($1, $2, $3, '/', true, $4, $5, $6, $7, $8, $9, $10)`,
    [
      tenant,
      module,
      module === 'tax_invoice' ? 'INV' : module === 'purchase_order' ? 'PO' : 'PV',
      extra.reset ?? true,
      lastNumber,
      seriesFy,
      extra.status ?? 'provisional',
      extra.status === 'confirmed' ? 'owner' : null,
      extra.status === 'confirmed' ? '2026-05-01' : null,
      extra.padding ?? 4,
    ],
  );
}

const lastNumber = async (tenant: string, module = 'payment_voucher'): Promise<string | undefined> =>
  (await admin.query<{ last_number: string }>(`SELECT last_number::text FROM procurement.number_series WHERE tenant_id = $1 AND module_type = $2`, [tenant, module])).rows[0]?.last_number;

const counters = async (tenant: string, module = 'payment_voucher'): Promise<Record<string, number>> => {
  const { rows } = await admin.query<{ fy_start: number; last_number: string }>(
    `SELECT fy_start, last_number::text FROM procurement.number_series_counters WHERE tenant_id = $1 AND module_type = $2 ORDER BY fy_start`,
    [tenant, module],
  );
  return Object.fromEntries(rows.map((r) => [String(r.fy_start), Number(r.last_number)]));
};

/** Take the next number for real, as the money route does, on a date in the year asked for. */
async function take(tenant: string, module: 'payment_voucher' | 'tax_invoice' | 'purchase_order', day: string): Promise<string> {
  const tx = { query: async (sql: string, params: unknown[] = []) => (await admin.query(sql, params)).rows };
  const ctx = { tenantId: tenant, principal: { kind: 'staff', id: ANYONE, roles: [] }, requestId: 'take' };
  await admin.query('BEGIN');
  try {
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenant]);
    const taken = await allocateNumber(tx as never, ctx as never, module, new Date(`${day}T12:00:00+05:30`));
    return taken.number;
  } finally {
    await admin.query('ROLLBACK');
  }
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
  // The database as it stood before 0128: every earlier migration, nothing after it.
  for (const { id, path } of all) if (id.localeCompare(MIGRATION) < 0) await admin.query(readFileSync(path, 'utf8'));

  for (const tenant of [...IN_DIRECTORY, OUTSIDE]) {
    await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, $2, $2, 'https://t.example.test')`, [tenant, `t0128-${tenant.slice(-2)}`]);
  }
  await admin.query(`SET session_replication_role = replica`);

  // Vouchers 0001 to 0003 this year, then one dated next year moved the row there: the old code's jam.
  await series(JAMMED, 'payment_voucher', 1, '2027-28');
  for (const n of ['0001', '0002', '0003']) await voucher(JAMMED, `PV/2026-27/${n}`, '2026-05-10');
  await voucher(JAMMED, 'PV/2027-28/0001', '2027-04-05');

  // Forty last year, twelve this year: the row knows this year's.
  await series(TWO, 'payment_voucher', 12, '2026-27');
  await voucher(TWO, 'PV/2025-26/0040', '2026-03-20');
  await voucher(TWO, 'PV/2026-27/0012', '2026-06-01');

  // Twelve this year, then one dated last year moved the row back and set it to 1.
  await series(BACKDATE, 'payment_voucher', 1, '2025-26');
  await voucher(BACKDATE, 'PV/2026-27/0012', '2026-06-01');
  await voucher(BACKDATE, 'PV/2025-26/0001', '2026-03-28');

  // Five in one spelling, then the old code restarted at the other: the row says 2, the year stands at 5.
  await series(SPELLED, 'payment_voucher', 2, '26-27');
  await voucher(SPELLED, 'PV/2026-27/0005', '2026-05-01');
  await voucher(SPELLED, 'PV/26-27/0002', '2026-06-01');

  await series(OFF, 'payment_voucher', 9, '2026-27', { reset: false });
  await voucher(OFF, 'PV/2026-27/0009', '2026-05-01');

  await series(SAVED, 'payment_voucher', 9, '2026-27', { reset: false, status: 'confirmed' });
  await voucher(SAVED, 'PV/2026-27/0009', '2026-05-01');

  await series(ORDERS, 'tax_invoice', 3, '2026-27');
  await invoice(ORDERS, 'INV/2026-27/0003', '2026-07-01');
  await series(ORDERS, 'purchase_order', 2, '2026-27');
  const po = await admin.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'procurement' AND table_name = 'purchase_orders' AND is_nullable = 'NO' AND column_default IS NULL`);
  const columns = po.rows.map((r: { column_name: string }) => r.column_name);
  const order = async (tenant: string, number: string): Promise<void> => {
    const value = (column: string): unknown => (column === 'tenant_id' ? tenant : column === 'number' ? number : column === 'id' ? randomUUID() : column.endsWith('_id') || column.endsWith('_by') ? ANYONE : 0);
    await admin.query(
      `INSERT INTO procurement.purchase_orders (${columns.join(', ')}, created_at) VALUES (${columns.map((_: string, i: number) => `$${String(i + 1)}`).join(', ')}, '2026-08-01T12:00:00+05:30')`,
      columns.map(value),
    );
  };
  await order(ORDERS, 'PO/2026-27/0002');

  // Twelve this year, then one dated next year took `last_number` to 1: refused, for good. Restart turned off in Settings.
  await series(STUCK, 'payment_voucher', 1, '2027-28', { reset: false, status: 'confirmed' });
  await voucher(STUCK, 'PV/2026-27/0012', '2026-05-01');
  await voucher(STUCK, 'PV/2027-28/0001', '2027-04-05');

  // One counter, up to 51, the last dated next year.
  await series(AHEAD, 'payment_voucher', 51, '2027-28', { reset: false, status: 'confirmed' });
  await voucher(AHEAD, 'PV/2026-27/0050', '2026-05-01');
  await voucher(AHEAD, 'PV/2027-28/0051', '2027-04-05');

  await series(ODD, 'purchase_order', 2, '2026-27', { padding: 5 });
  await order(ODD, 'PO/2026-27/00002');
  await order(ODD, 'IMP-20240412153022123456'); // twenty digits: past any bigint
  await order(ODD, 'PO-20240412'); // typed: not the twenty-millionth order
  await order(ODD, 'PO-240412'); // typed, and short enough to have passed for one
  await series(ROOMY, 'payment_voucher', 1000, '2026-27', { padding: 1 });
  await voucher(ROOMY, 'PV/2026-27/1000', '2026-05-01');
  await series(ODD, 'payment_voucher', 1, '2026-27');
  await voucher(ODD, 'PV/206-7/0001', '0206-05-01'); // a year outside the table's range
  await voucher(ODD, 'PV/2026-27/0001', '2026-05-01');

  await series(SPELLS, 'payment_voucher', 1, '2026-27');
  await voucher(SPELLS, 'PV/2026-27/0007', '2026-03-30'); // dated last year, numbered this year
  await voucher(SPELLS, 'PV/2024/0004', '2026-05-01');
  await voucher(SPELLS, 'PV/23/0003', '2026-05-01');
  await voucher(SPELLS, 'PV/22-23/0002', '2026-05-01');
  await series(SPELLS, 'tax_invoice', 3, '2026-27');
  await invoice(SPELLS, 'INV/0003', '2026-07-01');

  await series(OUTSIDE, 'payment_voucher', 5, '2026-27');
  await voucher(OUTSIDE, 'PV/2026-27/0005', '2026-05-01');

  await admin.query(`SET session_replication_role = DEFAULT`);
  for (const tenant of IN_DIRECTORY) {
    await admin.query(`INSERT INTO tenancy.tenant_directory (tenant_id, slug, legal_name) VALUES ($1, $2, $2)`, [tenant, `t0128-${tenant.slice(-2)}`]);
  }

  // Owns the tables, as `cog_migrator` does, and cannot bypass row level security: FORCE applies to it.
  await admin.query(`CREATE ROLE t_migrator NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  await admin.query(`GRANT USAGE ON SCHEMA finance, tenancy TO t_migrator`);
  await admin.query(`GRANT USAGE, CREATE ON SCHEMA procurement TO t_migrator`);
  await admin.query(`GRANT SELECT ON tenancy.tenant_directory TO t_migrator`);
  await admin.query(`GRANT REFERENCES ON tenancy.tenants TO t_migrator`);
  for (const table of ['procurement.number_series', 'procurement.purchase_orders', 'finance.vendor_payments', 'finance.client_invoices']) {
    await admin.query(`ALTER TABLE ${table} OWNER TO t_migrator`);
  }

  await admin.query('BEGIN');
  await admin.query('SET LOCAL ROLE t_migrator');
  await admin.query(readFileSync(target.path, 'utf8'));
  await admin.query('COMMIT');
}, 600_000);

afterAll(async () => {
  await admin?.end().catch(() => undefined);
  await postgres?.stop().catch(() => undefined);
});

describe('migration 0128: each year counts on from what was actually issued in it', () => {
  it('runs as a role that cannot bypass row level security, on tables that force it', async () => {
    const role = await admin.query<{ b: boolean; s: boolean }>(`SELECT rolbypassrls AS b, rolsuper AS s FROM pg_roles WHERE rolname = 't_migrator'`);
    expect(role.rows[0]).toEqual({ b: false, s: false });
    const table = await admin.query<{ f: boolean }>(`SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = 'finance.vendor_payments'::regclass`);
    expect(table.rows[0]).toEqual({ f: true });
  });

  it('frees a series the old code had jammed: this year carries on past what it issued', async () => {
    expect(await counters(JAMMED)).toEqual({ '2026': 3, '2027': 1 });
    expect(await take(JAMMED, 'payment_voucher', '2026-09-01')).toBe('PV/2026-27/0004');
    expect(await take(JAMMED, 'payment_voucher', '2027-05-01')).toBe('PV/2027-28/0002');
  });

  it('knows both years of a series with documents in two', async () => {
    expect(await counters(TWO)).toEqual({ '2025': 40, '2026': 12 });
    expect(await take(TWO, 'payment_voucher', '2026-03-28')).toBe('PV/2025-26/0041');
    expect(await take(TWO, 'payment_voucher', '2026-09-01')).toBe('PV/2026-27/0013');
  });

  it('is not misled by a back-dated document having moved the row', async () => {
    expect(await counters(BACKDATE)).toEqual({ '2025': 1, '2026': 12 });
    expect(await take(BACKDATE, 'payment_voucher', '2026-09-01')).toBe('PV/2026-27/0013');
  });

  it('counts a year as one whichever way it was spelled', async () => {
    expect(await counters(SPELLED)).toEqual({ '2026': 5 });
  });

  it('frees a series that was jammed and had restart turned off, which is all there was to do about it', async () => {
    expect(await lastNumber(STUCK)).toBe('12');
    expect(await counters(STUCK)).toEqual({ '2026': 12, '2027': 1 });
    expect(await take(STUCK, 'payment_voucher', '2026-09-01')).toBe('PV/2026-27/0013');
  });

  it('leaves a series that does not restart ready for when it does: a document dated ahead is not met later', async () => {
    expect(await lastNumber(AHEAD)).toBe('51');
    expect(await counters(AHEAD)).toEqual({ '2026': 50, '2027': 51 });
    await admin.query(`UPDATE procurement.number_series SET reset_each_fy = true WHERE tenant_id = $1 AND module_type = 'payment_voucher'`, [AHEAD]);
    expect(await take(AHEAD, 'payment_voucher', '2027-05-01')).toBe('PV/2027-28/0052');
  });

  it('is not stopped or moved by numbers the series did not issue', async () => {
    expect(await counters(ODD, 'purchase_order')).toEqual({ '2026': 2 });
    expect(await take(ODD, 'purchase_order', '2026-09-01')).toBe('PO/2026-27/00003');
    expect(await lastNumber(ODD, 'purchase_order')).toBe('2');
    expect(await counters(ODD)).toEqual({ '2026': 1 });
    // and a voucher past its padding is a number the series issued
    expect(await counters(ROOMY)).toEqual({ '2026': 1000 });
    expect(await take(ROOMY, 'payment_voucher', '2026-09-01')).toBe('PV/2026-27/1001');
  });

  it('gives the runtime no way to delete a counter, or the series it hangs from', async () => {
    for (const table of ['procurement.number_series_counters', 'procurement.number_series']) {
      await admin.query('BEGIN');
      await admin.query(`SET LOCAL ROLE app_runtime`);
      await expect(admin.query(`DELETE FROM ${table}`), table).rejects.toMatchObject({ code: '42501' });
      await admin.query('ROLLBACK');
    }
  });

  it('keeps `last_number` at or past every year, so turning restart off cannot re-issue a number', async () => {
    expect(await lastNumber(JAMMED)).toBe('3');
  });

  it('makes the correction 0099 meant to: a provisional statutory series restarts, and a saved format is left alone', async () => {
    const reset = async (tenant: string): Promise<boolean | undefined> =>
      (await admin.query<{ reset_each_fy: boolean }>(`SELECT reset_each_fy FROM procurement.number_series WHERE tenant_id = $1`, [tenant])).rows[0]?.reset_each_fy;
    expect(await reset(OFF)).toBe(true);
    expect(await reset(SAVED)).toBe(false);
    expect(await counters(SAVED)).toEqual({ '2026': 9 });
    expect(await take(OFF, 'payment_voucher', '2026-09-01')).toBe('PV/2026-27/0010');
    expect(await take(SAVED, 'payment_voucher', '2026-09-01')).toBe('PV/2026-27/0010');
  });

  it('reads tax invoices, and purchase orders of a series that restarts, by their own dates', async () => {
    expect(await counters(ORDERS, 'tax_invoice')).toEqual({ '2026': 3 });
    expect(await counters(ORDERS, 'purchase_order')).toEqual({ '2026': 2 });
    expect(await take(ORDERS, 'tax_invoice', '2026-09-01')).toBe('INV/2026-27/0004');
    expect(await take(ORDERS, 'purchase_order', '2026-09-01')).toBe('PO/2026-27/0003');
  });

  it('counts a number in the year it spells, as that is what the next one can collide with; failing that, by its date', async () => {
    expect(await counters(SPELLS)).toEqual({ '2022': 2, '2023': 3, '2024': 4, '2026': 7 });
    expect(await counters(SPELLS, 'tax_invoice')).toEqual({ '2026': 3 });
    expect(await take(SPELLS, 'payment_voucher', '2026-09-01')).toBe('PV/2026-27/0008');
  });

  it('reaches only the tenants in the directory, and the allocator carries on a series it could not reach', async () => {
    expect(await counters(OUTSIDE)).toEqual({});
    // made before the directory: the number after where it stood, not one it holds. Today, as the carry covers the years a
    // document can still be dated in.
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    expect(await take(OUTSIDE, 'payment_voucher', today)).toMatch(/^PV\/\d{4}-\d{2}\/0006$/);
  });

  it('counts the same run as a role that bypasses row level security: every statement names its tenant', async () => {
    const everything = async (): Promise<unknown> => ({
      counters: (await admin.query(`SELECT tenant_id, module_type, fy_start, last_number::text FROM procurement.number_series_counters ORDER BY 1, 2, 3`)).rows,
      series: (await admin.query(`SELECT tenant_id, module_type, last_number::text, reset_each_fy FROM procurement.number_series ORDER BY 1, 2`)).rows,
    });
    const before = await everything();
    const migration = collectMigrations(SERVICES_DIR).find((m) => m.id === MIGRATION);
    await admin.query('BEGIN');
    const role = await admin.query<{ b: boolean }>(`SELECT rolbypassrls OR rolsuper AS b FROM pg_roles WHERE rolname = current_user`);
    expect(role.rows[0]?.b).toBe(true);
    await admin.query(`DROP TABLE procurement.number_series_counters`);
    await admin.query(readFileSync(migration!.path, 'utf8'));
    await admin.query('COMMIT');
    expect(await everything()).toEqual(before);
  });
});
