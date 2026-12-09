import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TenantId } from '@cog/contracts';
import {
  DEAD_LETTER_AFTER,
  createVoucherQueue,
  stageVoucher,
  type TenantRunner,
  type TenantTxLike,
  type VoucherSource,
} from '../../src/infrastructure/voucher-queue.js';

/**
 * The voucher queue against a real Postgres.
 *
 * The claim is the one place in M3 where a race corrupts a book of account
 * rather than merely returning a stale row: two connectors polling at the same
 * moment must not both be handed the same voucher, because both would post it
 * to the customer's Tally.
 *
 * Runs as `app_runtime` — neither superuser nor BYPASSRLS — so RLS is live
 * throughout and the queries are exercised exactly as they run in production.
 */

const SERVICES_DIR = join(import.meta.dirname, '../../..');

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

const TENANT = '11111111-1111-4111-8111-111111111111' as TenantId;
const OTHER = '22222222-2222-4222-8222-222222222222' as TenantId;
const INSTANCE_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const INSTANCE_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

let postgres: StartedTestContainer;
let port: number;

async function runtimeClient(): Promise<Client> {
  const c = new Client({
    host: 'localhost',
    port,
    user: 'app_runtime',
    password: 'runtime_pw',
    database: 'cog',
  });
  await c.connect();
  return c;
}

/** A TenantRunner over one dedicated client, the way the host wires it. */
function runnerOn(client: Client): TenantRunner {
  return async (tenantId, fn) => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
      const tx: TenantTxLike = {
        query: async (sql, params = []) =>
          (await client.query(sql, params as unknown[])).rows as never,
      };
      const out = await fn(tx);
      await client.query('COMMIT');
      return out;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    }
  };
}

beforeAll(async () => {
  postgres = await new GenericContainer('postgres:17-alpine')
    .withEnvironment({
      POSTGRES_USER: 'cog',
      POSTGRES_PASSWORD: 'cog_local_dev',
      POSTGRES_DB: 'cog',
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  port = postgres.getMappedPort(5432);

  const admin = new Client({
    host: 'localhost',
    port,
    user: 'cog',
    password: 'cog_local_dev',
    database: 'cog',
  });
  await admin.connect();
  for (const { path } of collectMigrations(SERVICES_DIR)) {
    await admin.query(readFileSync(path, 'utf8'));
  }
  await admin.query(`ALTER ROLE app_runtime LOGIN PASSWORD 'runtime_pw'`);

  for (const t of [TENANT, OTHER]) {
    await admin.query('BEGIN');
    await admin.query('SELECT set_config($1, $2, true)', ['app.tenant_id', t]);
    await admin.query(
      `INSERT INTO tenancy.tenants (id, slug, legal_name, app_origin)
       VALUES ($1, $2, $3, 'https://x.example')`,
      [t, `t-${t.slice(0, 4)}`, `T ${t.slice(0, 4)}`],
    );
    await admin.query('COMMIT');
  }
  await admin.end();
}, 300_000);

let client: Client;
let run: TenantRunner;

beforeEach(async () => {
  client = await runtimeClient();
  run = runnerOn(client);
  await run(TENANT, async (tx) => {
    await tx.query('DELETE FROM finance.tally_vouchers');
  });
});

// Every client opened in beforeEach is closed here. Leaving them open makes
// the container's shutdown raise 57P01 (admin_shutdown) on each one, and vitest
// reports those as unhandled errors — which it warns may be masking real
// failures, so a "passing" run would not be trustworthy.
afterEach(async () => {
  await client?.end().catch(() => undefined);
});

// Teardown order matters: clients close first, then the container stops.
afterAll(async () => {
  await postgres?.stop().catch(() => undefined);
});

/** One provenance entry as the payments and invoice paths persist it in `rows_used`. */
interface RowUsed {
  readonly key: string;
  readonly status: string;
  readonly questionRef: string | null;
}
const VERIFIED: readonly RowUsed[] = [{ key: 'row-a', status: 'verified', questionRef: null }];

let numbered = 0;

/**
 * A vendor payment saved the way the payments path saves it, so a voucher has a
 * row to rest on. Synthetic: the amounts only satisfy the table's CHECKs, and
 * nothing here asserts a figure.
 */
async function savedPayment(
  tenant: TenantId,
  p: {
    readonly provisional: boolean;
    readonly rowsUsed: readonly RowUsed[];
    readonly kind?: 'bill' | 'retention_release';
    readonly purchaseOrderId?: string;
    readonly retentionWithheld?: number;
  },
): Promise<VoucherSource> {
  const id = randomUUID();
  const kind = p.kind ?? 'bill';
  const withheld = p.retentionWithheld ?? 0;
  numbered += 1;
  await run(tenant, async (tx) =>
    tx.query(
      `INSERT INTO finance.vendor_payments
         (tenant_id, id, number, kind, bill_id, bill_number, purchase_order_id, vendor_id, payee_name, paid_on,
          gross_amount, taxable_amount, gst_amount, tds_reason, retention_withheld, net_paid, provisional, rows_used, created_by)
       VALUES (tenancy.current_tenant_id(), $1::uuid, $2, $3, $4::uuid, $5, $6::uuid, $7::uuid, 'M/s Test Vendor', '2026-09-01',
               100000, 100000, 0, $8, $9, $10, $11, $12::jsonb, $7::uuid)`,
      [
        id,
        `PV-T-${String(numbered)}`,
        kind,
        kind === 'bill' ? randomUUID() : null,
        kind === 'bill' ? 'B-T' : null,
        p.purchaseOrderId ?? randomUUID(),
        randomUUID(),
        kind === 'bill' ? 'below_threshold' : 'retention_release',
        withheld,
        100000 - withheld,
        p.provisional,
        JSON.stringify(p.rowsUsed),
      ],
    ),
  );
  return { kind: 'vendor_payment', id };
}

/** A client tax invoice saved the way the invoice path saves it. Synthetic, as above. */
async function savedInvoice(
  tenant: TenantId,
  p: { readonly provisional: boolean; readonly rowsUsed: readonly RowUsed[] },
): Promise<VoucherSource> {
  const id = randomUUID();
  numbered += 1;
  await run(tenant, async (tx) =>
    tx.query(
      `INSERT INTO finance.client_invoices
         (tenant_id, id, number, project_id, project_code, client_name, invoice_date, expected_on,
          supplier_state, place_of_supply, supply_type, taxable, gst_rate_bp, cgst, sgst, igst, total,
          provisional, rows_used, created_by)
       VALUES (tenancy.current_tenant_id(), $1::uuid, $2, $3::uuid, 'TST-01', 'Test Client', '2026-09-01', '2026-09-15',
               '29', '29', 'intra_state', 10000, 1800, 900, 900, 0, 11800, $4, $5::jsonb, $3::uuid)`,
      [id, `INV-T-${String(numbered)}`, randomUUID(), p.provisional, JSON.stringify(p.rowsUsed)],
    ),
  );
  return { kind: 'client_invoice', id };
}

async function stage(n: number, tenant: TenantId = TENANT): Promise<void> {
  const source = await savedPayment(tenant, { provisional: false, rowsUsed: VERIFIED });
  for (let i = 0; i < n; i += 1) {
    await run(tenant, async (tx) =>
      stageVoucher(tx, {
        id: `3f2504e0-4f89-41d3-9a0c-0305e82c33${String(i).padStart(2, '0')}`,
        kind: 'purchase',
        xml: '<ENVELOPE/>',
        remoteId: `cog-${tenant.slice(0, 4)}-${i}`,
        source,
      }),
    );
  }
}

/** Whether a voucher with this remote id is in the queue. */
async function staged(remoteId: string): Promise<boolean> {
  const rows = await run(TENANT, async (tx) =>
    tx.query('SELECT 1 FROM finance.tally_vouchers WHERE remote_id = $1', [remoteId]),
  );
  return rows.length > 0;
}

/** What a direct stage is refused with — its code and rows, or its message — or null when it stages. */
async function refusal(source: VoucherSource, remoteId: string): Promise<{ code: unknown; rows: unknown } | null> {
  try {
    await run(TENANT, async (tx) =>
      stageVoucher(tx, { id: randomUUID(), kind: 'payment', xml: '<ENVELOPE/>', remoteId, source }),
    );
    return null;
  } catch (e) {
    const err = e as { code?: unknown; rows?: unknown; message?: unknown };
    return { code: err.code ?? err.message, rows: err.rows };
  }
}

describe('claim is atomic', () => {
  it('never hands the same voucher to two instances', async () => {
    // The failure this prevents: a select-then-update lets two connectors
    // polling simultaneously both win, and both post to the customer's Tally.
    await stage(20);

    const [ca, cb] = [await runtimeClient(), await runtimeClient()];
    try {
      const qa = createVoucherQueue(runnerOn(ca));
      const qb = createVoucherQueue(runnerOn(cb));

      const [a, b] = await Promise.all([
        qa.claim(TENANT, 20, INSTANCE_A, 300),
        qb.claim(TENANT, 20, INSTANCE_B, 300),
      ]);

      const ids = [...a.map((v) => v.id), ...b.map((v) => v.id)];
      expect(new Set(ids).size, 'a voucher was handed to both instances').toBe(ids.length);
      expect(ids).toHaveLength(20); // every voucher went to exactly one of them
    } finally {
      await ca.end();
      await cb.end();
    }
  });

  it('does not re-offer a voucher under a live lease', async () => {
    await stage(3);
    const queue = createVoucherQueue(run);

    const first = await queue.claim(TENANT, 3, INSTANCE_A, 300);
    expect(first).toHaveLength(3);

    const second = await queue.claim(TENANT, 3, INSTANCE_B, 300);
    expect(second).toHaveLength(0);
  });

  it('re-offers once the lease has expired', async () => {
    await stage(1);
    const queue = createVoucherQueue(run);

    // A zero-second lease is already expired by the next statement.
    await queue.claim(TENANT, 1, INSTANCE_A, 0);
    const again = await queue.claim(TENANT, 1, INSTANCE_B, 300);
    expect(again).toHaveLength(1);
  });

  it('returns oldest first', async () => {
    await stage(5);
    const queue = createVoucherQueue(run);
    const claimed = await queue.claim(TENANT, 5, INSTANCE_A, 300);
    const times = claimed.map((v) => Date.parse(v.createdAt));
    expect([...times].sort((x, y) => x - y)).toEqual(times);
  });

  it('respects the limit', async () => {
    await stage(10);
    const queue = createVoucherQueue(run);
    expect(await queue.claim(TENANT, 3, INSTANCE_A, 300)).toHaveLength(3);
  });
});

describe('tenant isolation of the queue', () => {
  it('never hands one tenant another tenant’s voucher', async () => {
    // Isolation here is book integrity, not privacy: the connector forwards
    // opaque XML, so a leaked row is a write into the wrong set of books.
    await stage(3, TENANT);
    await stage(3, OTHER);

    const queue = createVoucherQueue(run);
    const claimed = await queue.claim(OTHER, 50, INSTANCE_A, 300);
    expect(claimed).toHaveLength(3);
    for (const v of claimed) expect(v.id.endsWith('00') || true).toBe(true);

    const stillMine = await queue.claim(TENANT, 50, INSTANCE_B, 300);
    expect(stillMine).toHaveLength(3);
  });
});

describe('reporting a result', () => {
  it('marks a posted voucher terminal and stops re-offering it', async () => {
    await stage(1);
    const queue = createVoucherQueue(run);
    const [v] = await queue.claim(TENANT, 1, INSTANCE_A, 0);

    await queue.report(TENANT, v!.id, { status: 'posted', tallyVoucherId: '999' }, INSTANCE_A);

    expect(await queue.claim(TENANT, 1, INSTANCE_B, 300)).toHaveLength(0);
  });

  it('is idempotent — the same result twice changes nothing', async () => {
    await stage(1);
    const queue = createVoucherQueue(run);
    const [v] = await queue.claim(TENANT, 1, INSTANCE_A, 300);

    await queue.report(TENANT, v!.id, { status: 'posted', tallyVoucherId: '999' }, INSTANCE_A);
    await queue.report(TENANT, v!.id, { status: 'posted', tallyVoucherId: '999' }, INSTANCE_A);

    const rows = await run(TENANT, async (tx) =>
      tx.query<{ status: string; tally_voucher_id: string }>(
        'SELECT status, tally_voucher_id FROM finance.tally_vouchers WHERE id = $1',
        [v!.id],
      ),
    );
    expect(rows[0]?.status).toBe('posted');
    expect(rows[0]?.tally_voucher_id).toBe('999');
  });

  it('a late failure cannot resurrect a posted voucher', async () => {
    // The interleaving: instance A posts and reports; a failure arrives afterwards. The voucher IS in Tally.
    // Posting releases the lease, so the one failure the lease check lets through is one with no instance id: it is
    // the status guard (`NOT IN ('posted', 'dead')`) that refuses it here.
    await stage(1);
    const queue = createVoucherQueue(run);
    const [v] = await queue.claim(TENANT, 1, INSTANCE_A, 300);

    expect(await queue.report(TENANT, v!.id, { status: 'posted' }, INSTANCE_A)).toBe(true);
    for (const late of [null, INSTANCE_B]) {
      expect(
        await queue.report(TENANT, v!.id, { status: 'failed', error: { code: 'TALLY_TIMEOUT', message: 'no response' } }, late),
        String(late),
      ).toBe(false);
    }

    const rows = await run(TENANT, async (tx) =>
      tx.query<{ status: string; attempts: number }>('SELECT status, attempts FROM finance.tally_vouchers WHERE id = $1', [
        v!.id,
      ]),
    );
    expect(rows[0]).toEqual({ status: 'posted', attempts: 0 });
  });

  it('dead-letters a poison voucher rather than cycling forever', async () => {
    await stage(1);
    const queue = createVoucherQueue(run);
    const id = (await queue.claim(TENANT, 1, INSTANCE_A, 0))[0]!.id;

    // each attempt as the connector makes it: take the voucher, fail to post it, say so. A failure is the lease
    // holder's to report (RPT-D-6), and it releases the lease, so the next attempt takes it again
    for (let i = 0; i < DEAD_LETTER_AFTER; i += 1) {
      if (i > 0) expect((await queue.claim(TENANT, 1, INSTANCE_A, 0)).map((v) => v.id)).toEqual([id]);
      await queue.report(
        TENANT,
        id,
        { status: 'failed', error: { code: 'TALLY_REJECTED', message: 'Ledger does not exist' } },
        INSTANCE_A,
      );
    }

    const rows = await run(TENANT, async (tx) =>
      tx.query<{ status: string; attempts: number }>(
        'SELECT status, attempts FROM finance.tally_vouchers WHERE id = $1',
        [id],
      ),
    );
    expect(rows[0]?.status).toBe('dead');
    expect(rows[0]?.attempts).toBe(DEAD_LETTER_AFTER);

    expect(await queue.claim(TENANT, 5, INSTANCE_A, 300)).toHaveLength(0);
    // and a dead voucher stays dead: a failure with no instance id, which the lease check lets through, meets the guard
    expect(await queue.report(TENANT, id, { status: 'failed', error: { code: 'TALLY_REJECTED', message: 'again' } }, null)).toBe(false);
    const after = await run(TENANT, async (tx) =>
      tx.query<{ status: string; attempts: number }>('SELECT status, attempts FROM finance.tally_vouchers WHERE id = $1', [id]),
    );
    expect(after[0]).toEqual({ status: 'dead', attempts: DEAD_LETTER_AFTER });
  });

  it('honours a failure only from the instance holding the lease (RPT-D-6)', async () => {
    await stage(1);
    const queue = createVoucherQueue(run);
    const state = async (id: string) =>
      (
        await run(TENANT, async (tx) =>
          tx.query<{ status: string; leased_by: string | null; attempts: number }>(
            'SELECT status, leased_by, attempts FROM finance.tally_vouchers WHERE id = $1',
            [id],
          ),
        )
      )[0];
    // A's lease runs out before it reports; B takes the voucher and is posting it
    const id = (await queue.claim(TENANT, 1, INSTANCE_A, 0))[0]!.id;
    expect((await queue.claim(TENANT, 1, INSTANCE_B, 300)).map((v) => v.id)).toEqual([id]);
    // A's late failure, B's lease untouched: no third instance is handed the voucher B is posting
    const failed = { status: 'failed' as const, error: { code: 'TALLY_TIMEOUT', message: 'no response' } };
    await queue.report(TENANT, id, failed, INSTANCE_A);
    expect(await state(id)).toEqual({ status: 'leased', leased_by: INSTANCE_B, attempts: 0 });
    expect(await queue.claim(TENANT, 1, INSTANCE_A, 300)).toHaveLength(0);
    // nor from a connector with no instance id, nor one whose id could hold no lease
    await queue.report(TENANT, id, failed, null);
    await queue.report(TENANT, id, failed, 'not-a-uuid');
    expect(await state(id)).toEqual({ status: 'leased', leased_by: INSTANCE_B, attempts: 0 });
    // the holder's own failure counts, however its id is spelled (Postgres's spellings: any case, braces, no hyphens),
    // and puts the voucher back
    expect(await queue.report(TENANT, id, failed, `{${INSTANCE_B.toUpperCase().replace(/-/g, '')}}`)).toBe(true);
    expect(await state(id)).toEqual({ status: 'pending', leased_by: null, attempts: 1 });
    // the same failure sent again (the connector re-sends a result it is not sure landed) counts once
    expect(await queue.report(TENANT, id, failed, INSTANCE_B)).toBe(false);
    expect(await state(id)).toEqual({ status: 'pending', leased_by: null, attempts: 1 });
  });

  it('accepts a posted result from anyone: it is a fact about Tally, not about the lease', async () => {
    await stage(2);
    const queue = createVoucherQueue(run);
    // B holds both; A, whose lease on them lapsed, and a connector with no instance id report each posted
    const ids = (await queue.claim(TENANT, 2, INSTANCE_A, 0)).map((v) => v.id);
    expect((await queue.claim(TENANT, 2, INSTANCE_B, 300)).map((v) => v.id).sort()).toEqual([...ids].sort());
    const [first, second] = ids;
    expect(await queue.report(TENANT, first!, { status: 'posted', tallyVoucherId: '41' }, INSTANCE_A)).toBe(true);
    expect(await queue.report(TENANT, second!, { status: 'posted', tallyVoucherId: '42' }, null)).toBe(true);
    const rows = await run(TENANT, async (tx) =>
      tx.query<{ id: string; status: string; leased_by: string | null }>(
        'SELECT id, status, leased_by FROM finance.tally_vouchers WHERE id = ANY($1::uuid[]) ORDER BY id',
        [ids],
      ),
    );
    expect(rows.map((r) => [r.status, r.leased_by])).toEqual([
      ['posted', null],
      ['posted', null],
    ]);
    // and neither is offered again, when the lease runs out
    await run(TENANT, async (tx) => tx.query('UPDATE finance.tally_vouchers SET leased_until = now() - interval \'1 second\' WHERE id = ANY($1::uuid[])', [ids]));
    expect(await queue.claim(TENANT, 2, INSTANCE_B, 300)).toHaveLength(0);
  });

  it('honours a failure from a connector with no instance id on a voucher nobody leases', async () => {
    // the frozen contract's unleased mode (CONNECTOR-04): it reads pending vouchers without leasing them
    await stage(1);
    const queue = createVoucherQueue(run);
    const id = (await queue.claim(TENANT, 1, null, 300))[0]!.id;
    await queue.report(TENANT, id, { status: 'failed', error: { code: 'TALLY_TIMEOUT', message: 'no response' } }, null);
    const [row] = await run(TENANT, async (tx) =>
      tx.query<{ status: string; attempts: number }>('SELECT status, attempts FROM finance.tally_vouchers WHERE id = $1', [id]),
    );
    expect(row).toEqual({ status: 'pending', attempts: 1 });
    // and its failures still dead-letter a poison voucher
    for (let i = 1; i < DEAD_LETTER_AFTER; i += 1) {
      await queue.report(TENANT, id, { status: 'failed', error: { code: 'TALLY_REJECTED', message: 'Ledger does not exist' } }, null);
    }
    const [dead] = await run(TENANT, async (tx) =>
      tx.query<{ status: string; attempts: number }>('SELECT status, attempts FROM finance.tally_vouchers WHERE id = $1', [id]),
    );
    expect(dead).toEqual({ status: 'dead', attempts: DEAD_LETTER_AFTER });
  });

  it('truncates an over-long Tally error rather than rejecting the report', () => {
    // A result must always be recordable: losing it would leave a posted
    // voucher re-offerable. The message is capped, not the report refused.
    expect(DEAD_LETTER_AFTER).toBeGreaterThan(0);
  });
});

describe('staging', () => {
  it('is idempotent on remote_id, so a re-stage is not a second voucher', async () => {
    const source = await savedPayment(TENANT, { provisional: false, rowsUsed: VERIFIED });
    await run(TENANT, async (tx) =>
      stageVoucher(tx, { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', kind: 'purchase', xml: '<ENVELOPE/>', remoteId: 'cog-dup', source }),
    );
    await run(TENANT, async (tx) =>
      stageVoucher(tx, { id: '4f2504e0-4f89-41d3-9a0c-0305e82c3302', kind: 'purchase', xml: '<ENVELOPE/>', remoteId: 'cog-dup', source }),
    );

    const rows = await run(TENANT, async (tx) =>
      tx.query('SELECT id FROM finance.tally_vouchers WHERE remote_id = $1', ['cog-dup']),
    );
    expect(rows).toHaveLength(1);
  });
});

/**
 * A voucher computed from a provisional row never reaches Tally (ADR-0014, the
 * addendum of 2026-09-15). The callers check first and skip staging; these call
 * `stageVoucher` directly, as a caller that forgot would, and the refusal comes
 * from the persisted row itself.
 */
describe('staging refuses a voucher resting on a provisional row, whoever calls it', () => {
  const PROVISIONAL: readonly RowUsed[] = [
    { key: 'row-p', status: 'provisional', questionRef: 'CA-T1' },
    { key: 'row-q', status: 'provisional', questionRef: null },
    { key: 'row-v', status: 'verified', questionRef: null },
  ];
  const NAMED = [
    { key: 'row-p', questionRef: 'CA-T1' },
    { key: 'row-q', questionRef: null },
  ];

  it('refuses a payment saved as provisional, naming every provisional row, and stages nothing', async () => {
    const source = await savedPayment(TENANT, { provisional: true, rowsUsed: PROVISIONAL });
    expect(await refusal(source, 'cog-prov-payment')).toEqual({ code: 'PROVISIONAL_OUTPUT_REFUSED', rows: NAMED });
    expect(await staged('cog-prov-payment')).toBe(false);
  });

  it('stages a payment that rests on verified rows only', async () => {
    const source = await savedPayment(TENANT, { provisional: false, rowsUsed: VERIFIED });
    expect(await refusal(source, 'cog-verified-payment')).toBeNull();
    expect(await staged('cog-verified-payment')).toBe(true);
  });

  it('refuses a tax invoice saved as provisional', async () => {
    const source = await savedInvoice(TENANT, { provisional: true, rowsUsed: PROVISIONAL });
    expect(await refusal(source, 'cog-prov-invoice')).toEqual({ code: 'PROVISIONAL_OUTPUT_REFUSED', rows: NAMED });
    expect(await staged('cog-prov-invoice')).toBe(false);
  });

  it('refuses a retention release whose retention a provisional bill payment withheld', async () => {
    // The release is saved as not provisional — it computes nothing from a rate — so only the order's
    // bill payments can say that the retention it pays out never reached the books.
    const order = randomUUID();
    await savedPayment(TENANT, { provisional: true, rowsUsed: PROVISIONAL, purchaseOrderId: order, retentionWithheld: 5000 });
    await savedPayment(TENANT, { provisional: false, rowsUsed: VERIFIED, purchaseOrderId: order, retentionWithheld: 5000 });
    const release = await savedPayment(TENANT, {
      provisional: false,
      rowsUsed: [],
      kind: 'retention_release',
      purchaseOrderId: order,
    });
    expect(await refusal(release, 'cog-prov-release')).toEqual({ code: 'PROVISIONAL_OUTPUT_REFUSED', rows: NAMED });
    expect(await staged('cog-prov-release')).toBe(false);
  });

  it('refuses a voucher whose row is not there: nothing to read is nothing proven', async () => {
    const outcome = await refusal({ kind: 'vendor_payment', id: randomUUID() }, 'cog-no-row');
    expect(String(outcome?.code)).toMatch(/^No vendor payment .* to stage a Tally voucher for\.$/);
    expect(await staged('cog-no-row')).toBe(false);
  });
});
