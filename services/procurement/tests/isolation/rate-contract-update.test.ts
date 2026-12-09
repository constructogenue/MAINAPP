import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TenantContext } from '@cog/contracts';
import type { TxLike } from '../../src/application/approval-subject.js';
import {
  DuplicateContractNumber,
  createRateContract,
  updateRateContract,
} from '../../src/application/rate-contracts.js';

/**
 * Changing a contract, on the real schema. A status change or a retitle goes through the whole-contract PUT, and an order line's
 * link to a rate is ON DELETE SET NULL (migration 0082): replacing the rates by delete and insert lost which rate every line was
 * priced under, for good. And once a screen could reach it, renumbering to a taken number answered the generic conflict.
 */
const SERVICES_DIR = join(import.meta.dirname, '../../..');

function migrations(): string[] {
  const found: Array<{ id: string; path: string }> = [];
  for (const service of readdirSync(SERVICES_DIR)) {
    const dir = join(SERVICES_DIR, service, 'src/infrastructure/migrations');
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) if (file.endsWith('.sql')) found.push({ id: file, path: join(dir, file) });
  }
  return found.sort((a, b) => a.id.localeCompare(b.id)).map((m) => m.path);
}

const TENANT = '0a000000-0000-4000-8000-0000000000c5';
const PERSON = '0f000000-0000-4000-8000-0000000000c5';
let postgres: StartedTestContainer | undefined;
let admin: Client;
let tx: TxLike;
const ctx = { tenantId: TENANT, principal: { id: PERSON } } as unknown as TenantContext;
let vendor = '';

const RATE = { tradeCode: 'HVAC', description: 'GI duct', uom: 'm', contractRate: '85000', validFrom: '2026-01-01', validTo: '2026-12-31' };

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({ POSTGRES_USER: 'cog', POSTGRES_PASSWORD: 'cog_local_dev', POSTGRES_DB: 'cog' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  admin = new Client({ host: 'localhost', port: postgres.getMappedPort(5432), user: 'cog', password: 'cog_local_dev', database: 'cog' });
  await admin.connect();
  for (const path of migrations()) await admin.query(readFileSync(path, 'utf8'));
  tx = { query: async (sql: string, params?: readonly unknown[]) => (await admin.query(sql, params as unknown[])).rows } as unknown as TxLike;
  await admin.query(`INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin) VALUES ($1, 't-rc', 't-rc', 'http://localhost')`, [TENANT]);
  vendor = randomUUID();
  await admin.query(`INSERT INTO procurement.vendors (tenant_id, id, name, code, status) VALUES ($1, $2, 'A vendor', 'V-RC', 'active')`, [TENANT, vendor]);
}, 240_000);

afterAll(async () => {
  await admin?.end();
  await postgres?.stop();
});

const itemsOf = async (contract: string): Promise<Array<{ id: string; rate: string; description: string }>> =>
  (
    await admin.query<{ id: string; rate: string; description: string }>(
      `SELECT id, contract_rate::text AS rate, description FROM procurement.rate_contract_items WHERE contract_id = $1 ORDER BY valid_from`,
      [contract],
    )
  ).rows;

async function lineUnder(item: string): Promise<string> {
  const order = randomUUID();
  const line = randomUUID();
  await admin.query(
    `INSERT INTO procurement.purchase_orders (tenant_id, id, number, vendor_id, state, taxable, gst, gross, created_by)
     VALUES ($1, $2, $3, $4, 'draft', 100, 0, 100, 'seed')`,
    [TENANT, order, `PO-${order.slice(0, 8)}`, vendor],
  );
  await admin.query(
    `INSERT INTO procurement.purchase_order_lines
       (tenant_id, id, purchase_order_id, line_no, description, hsn_sac, quantity_micros, unit_rate, gst_rate_bp, rate_contract_item_id)
     VALUES ($1, $2, $3, 1, 'Duct', '7308', 1000000, 85000, 1800, $4)`,
    [TENANT, line, order, item],
  );
  return line;
}

const linkOf = async (line: string): Promise<string | null> =>
  (await admin.query<{ item: string | null }>(`SELECT rate_contract_item_id AS item FROM procurement.purchase_order_lines WHERE id = $1`, [line])).rows[0]?.item ?? null;

describe('changing a rate contract', () => {
  it('keeps a rate that is still there, and the order line priced under it', async () => {
    const { id } = await createRateContract(tx, ctx, { vendorId: vendor, number: 'RC-KEEP', title: 'Kept', status: 'draft', items: [RATE] });
    const [item] = await itemsOf(id);
    const line = await lineUnder(item?.id ?? '');

    // a status change
    await updateRateContract(tx, ctx, id, { number: 'RC-KEEP', title: 'Kept', status: 'withdrawn', items: [RATE] });
    // a retitle, with a new rate and wording on the same period: the same rate, changed
    await updateRateContract(tx, ctx, id, { number: 'RC-KEEP', title: 'Retitled', status: 'active', items: [{ ...RATE, contractRate: '90000', description: 'GI duct, 24 gauge' }] });

    const after = await itemsOf(id);
    expect(after).toEqual([{ id: item?.id, rate: '90000', description: 'GI duct, 24 gauge' }]);
    expect(await linkOf(line)).toBe(item?.id);
  });

  it('adds a period and drops one that went, which a line priced under it no longer points to', async () => {
    const { id } = await createRateContract(tx, ctx, { vendorId: vendor, number: 'RC-MOVE', title: 'Moved', status: 'draft', items: [{ ...RATE, tradeCode: 'ELEC' }] });
    const [item] = await itemsOf(id);
    const line = await lineUnder(item?.id ?? '');
    const later = { ...RATE, tradeCode: 'ELEC', validFrom: '2027-01-01', validTo: '2027-12-31' };

    await updateRateContract(tx, ctx, id, { number: 'RC-MOVE', title: 'Moved', status: 'draft', items: [later] });

    const after = await itemsOf(id);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).not.toBe(item?.id);
    expect(await linkOf(line)).toBeNull();
  });

  it('says a taken number is taken, and changes nothing', async () => {
    await createRateContract(tx, ctx, { vendorId: vendor, number: 'RC-TAKEN', title: 'Taken', status: 'draft', items: [{ ...RATE, tradeCode: 'PLUMB' }] });
    const { id } = await createRateContract(tx, ctx, { vendorId: vendor, number: 'RC-OTHER', title: 'Other', status: 'draft', items: [{ ...RATE, tradeCode: 'CIVIL' }] });

    await expect(updateRateContract(tx, ctx, id, { number: 'RC-TAKEN', title: 'Other', status: 'draft', items: [{ ...RATE, tradeCode: 'CIVIL' }] })).rejects.toBeInstanceOf(DuplicateContractNumber);

    const kept = await admin.query<{ number: string }>(`SELECT number FROM procurement.rate_contracts WHERE id = $1`, [id]);
    expect(kept.rows[0]?.number).toBe('RC-OTHER');
  });
});
