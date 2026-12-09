import type { TenantId, Voucher } from '@cog/contracts';
import type { VoucherQueue, VoucherResult } from '../api/connector.js';
import { ProvisionalOutputRefused, type RefusedRow } from '../domain/go-live-gate.js';

/**
 * The staged-voucher queue, backed by `finance.tally_vouchers`.
 *
 * Runs through a tenant-scoped transaction supplied by the host, so RLS applies
 * to every statement here. Nothing in this file adds a `WHERE tenant_id = ...`
 * of its own — the policy does that, and duplicating it in application code is
 * how the two drift apart and one of them gets forgotten.
 */

export interface TenantTxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<R[]>;
}

/** Runs a callback inside a transaction with the tenant context set. */
export type TenantRunner = <T>(
  tenantId: TenantId,
  fn: (tx: TenantTxLike) => Promise<T>,
) => Promise<T>;

interface VoucherRow extends Record<string, unknown> {
  id: string;
  kind: string;
  xml: string;
  created_at: Date;
  attempts: number;
}

const toVoucher = (r: VoucherRow): Voucher => ({
  id: r.id,
  kind: r.kind,
  xml: r.xml,
  createdAt: r.created_at.toISOString(),
  attempts: r.attempts,
});

/**
 * Attempts after which a voucher stops being re-offered.
 *
 * Provisional, and agreed with the connector session as changeable. It counts
 * PERMANENT failures only — see CONNECTOR-02, where the increment point is
 * still undefined on the wire. Counting hand-outs instead would dead-letter a
 * whole batch in minutes when a connector crash-loops, with nothing having
 * reached Tally.
 */
export const DEAD_LETTER_AFTER = 5;

/**
 * A connector's instance id as the uuid Postgres would read it, or `undefined` when it is none. Postgres takes a uuid in
 * any case, with or without braces around it, and with hyphens or without them; this reads the 32 hex digits and writes
 * them in the canonical form, so the comparison never depends on how the connector spelled its id.
 */
export function instanceUuid(id: string): string | undefined {
  const braced = /^\{(.*)\}$/.exec(id);
  const hex = (braced?.[1] ?? id).replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) return undefined;
  const h = hex.toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function createVoucherQueue(run: TenantRunner): VoucherQueue {
  return {
    async claim(tenantId, limit, instanceId, leaseSeconds) {
      return run(tenantId, async (tx) => {
        if (instanceId === null) {
          // The frozen contract's unleased path: a connector that omits
          // X-Connector-Instance gets the old behaviour. This is CONNECTOR-04 —
          // it re-opens the double-post hole, and it protects a population of
          // zero deployed builds. Implemented as frozen, not as recommended.
          const rows = await tx.query<VoucherRow>(
            `SELECT id, kind, xml, created_at, attempts
               FROM finance.tally_vouchers
              WHERE status = 'pending'
              ORDER BY created_at
              LIMIT $1`,
            [limit],
          );
          return rows.map(toVoucher);
        }

        // ONE statement, not a select followed by an update.
        //
        // Two connectors polling at the same moment would both win a
        // select-then-update, hand the same voucher to two machines, and put it
        // into a book of account twice. `FOR UPDATE SKIP LOCKED` lets the
        // second poller take the next rows instead of blocking on the first.
        const rows = await tx.query<VoucherRow>(
          `WITH claimable AS (
             SELECT tenant_id, id
               FROM finance.tally_vouchers
              WHERE status IN ('pending', 'leased')
                AND (leased_until IS NULL OR leased_until < now())
              ORDER BY created_at
              LIMIT $1
              FOR UPDATE SKIP LOCKED
           )
           UPDATE finance.tally_vouchers v
              SET status       = 'leased',
                  leased_by    = $2::uuid,
                  leased_until = now() + make_interval(secs => $3)
             FROM claimable c
            WHERE v.tenant_id = c.tenant_id AND v.id = c.id
          RETURNING v.id, v.kind, v.xml, v.created_at, v.attempts`,
          [limit, instanceId, leaseSeconds],
        );
        return rows.map(toVoucher);
      });
    },

    async report(tenantId, voucherId, result: VoucherResult, instanceId: string | null): Promise<boolean> {
      return run(tenantId, async (tx) => {
        if (result.status === 'posted') {
          // A posted report is a fact about Tally, not about the queue, and it
          // is terminal. Accepted regardless of who holds the lease: refusing a
          // late report from an instance whose lease expired would leave the
          // voucher re-offerable when it is already in the customer's books.
          //
          // `status <> 'posted'` makes the repeat a no-op rather than an error,
          // which is what the contract's idempotency promise requires.
          const posted = await tx.query(
            `UPDATE finance.tally_vouchers
                SET status = 'posted',
                    tally_voucher_id = $2,
                    posted_at = now(),
                    leased_by = NULL,
                    leased_until = NULL
              WHERE id = $1 AND status <> 'posted'
              RETURNING id`,
            [voucherId, result.tallyVoucherId ?? null],
          );
          // The operator directory learns that Tally took something (0090) —
          // on the first report only; a repeated report posts nothing new.
          if (posted.length > 0) await tx.query(`SELECT tenancy.note_tenant_activity('posted')`);
          return posted.length > 0;
        }

        // A failure increments the attempt count and dead-letters once the
        // budget is spent, so a poison voucher stops cycling forever.
        //
        // It does NOT overwrite a voucher already marked posted: a stale
        // failure arriving after a success must not resurrect it.
        //
        // And it is the lease holder's to report (RPT-D-6). A failure releases
        // the lease and puts the voucher back for the taking, so one from an
        // instance whose lease expired, while another instance holds it and is
        // posting it, would hand it to a third: two posts into one book of
        // account. A connector that sent no instance id (the frozen contract's
        // unleased mode) reports only on a voucher nobody leases.
        //
        // The instance is compared as a uuid. `claim` casts it with `::uuid`,
        // which takes every spelling Postgres does (braces, any case, hyphens
        // or none), so the same spellings are read here, by `instanceUuid`; an
        // id that is no uuid at all could hold no lease, and its report changes
        // nothing rather than failing the request (the connector re-sends a
        // result it got no 2xx for).
        //
        // A limit, recorded with RPT-D-6: the fence is the instance, not the
        // lease, so one instance's stale failure from an earlier lease of the
        // same voucher would count against its later one. The connector reports
        // one result at a time, after recovering its journal, so it cannot send
        // one; a per-lease token would be a change to the frozen contract.
        const holder = instanceId === null ? null : instanceUuid(instanceId);
        if (holder === undefined) return false;
        const changed = await tx.query(
          `UPDATE finance.tally_vouchers
              SET attempts = attempts + 1,
                  status = CASE WHEN attempts + 1 >= $3 THEN 'dead' ELSE 'pending' END,
                  last_error_code = $2,
                  last_error_message = left($4, 4096),
                  leased_by = NULL,
                  leased_until = NULL
            WHERE id = $1 AND status NOT IN ('posted', 'dead')
              AND leased_by IS NOT DISTINCT FROM $5::uuid
          RETURNING id`,
          [
            voucherId,
            result.error?.code ?? 'UNKNOWN',
            DEAD_LETTER_AFTER,
            result.error?.message ?? '',
            holder,
          ],
        );
        return changed.length > 0;
      });
    },

    async touchInstance(tenantId, instanceId, version) {
      if (instanceId === null) return;
      return run(tenantId, async (tx) => {
        // This is what makes "the connector is down" a diagnosable support
        // category rather than a guess.
        await tx.query(
          `INSERT INTO tenancy.connector_instances (tenant_id, id, version, last_seen_at)
           VALUES (tenancy.current_tenant_id(), $1::uuid, $2, now())
           ON CONFLICT (tenant_id, id)
           DO UPDATE SET last_seen_at = now(), version = EXCLUDED.version`,
          [instanceId, version ?? ''],
        );
        await tx.query(`SELECT tenancy.note_tenant_activity('connector_seen')`);
      });
    },
  };
}

/**
 * The row a staged voucher is the double entry of. That row, never the caller,
 * says whether the voucher rests on a provisional value.
 */
export type VoucherSource =
  | { readonly kind: 'vendor_payment'; readonly id: string }
  | { readonly kind: 'client_invoice'; readonly id: string };

export interface StagedVoucher {
  readonly id: string;
  readonly kind: string;
  readonly xml: string;
  readonly remoteId: string;
  readonly source: VoucherSource;
}

interface SourceRow extends Record<string, unknown> {
  id: string;
  provisional: boolean;
  rows_used: ReadonlyArray<{ readonly key?: unknown; readonly status?: unknown; readonly questionRef?: unknown }>;
}

/**
 * Every provisional row a voucher would rest on, read from what was persisted:
 * the payment's or the invoice's own `provisional` and `rows_used`, and for a
 * retention release the order's bill payments that withheld what it pays out.
 * As in the go-live gate, anything not exactly `verified` counts. Empty when
 * nothing provisional stands behind the voucher.
 */
async function provisionalBehind(tx: TenantTxLike, source: VoucherSource): Promise<RefusedRow[]> {
  const rows: SourceRow[] = [];
  if (source.kind === 'vendor_payment') {
    const [payment] = await tx.query<SourceRow & { kind: string; purchase_order_id: string }>(
      `SELECT id::text AS id, provisional, rows_used, kind, purchase_order_id::text AS purchase_order_id
         FROM finance.vendor_payments WHERE id = $1::uuid`,
      [source.id],
    );
    // nothing to read is nothing proven: a voucher for a row that is not there is not staged
    if (payment === undefined) throw new Error(`No vendor payment ${source.id} to stage a Tally voucher for.`);
    rows.push(payment);
    if (payment.kind === 'retention_release') {
      // A release computes nothing from a rate (CA-20). What it pays out was withheld by the
      // order's bill payments, and one of those resting on a provisional row keeps it out of the books.
      rows.push(
        ...(await tx.query<SourceRow>(
          `SELECT id::text AS id, provisional, rows_used FROM finance.vendor_payments
            WHERE purchase_order_id = $1::uuid AND kind = 'bill' AND retention_withheld > 0 AND provisional`,
          [payment.purchase_order_id],
        )),
      );
    }
  } else {
    const [invoice] = await tx.query<SourceRow>(
      `SELECT id::text AS id, provisional, rows_used FROM finance.client_invoices WHERE id = $1::uuid`,
      [source.id],
    );
    if (invoice === undefined) throw new Error(`No client invoice ${source.id} to stage a Tally voucher for.`);
    rows.push(invoice);
  }
  const refused = new Map<string, RefusedRow>();
  for (const row of rows) {
    const named = row.rows_used.filter((r) => r.status !== 'verified');
    for (const r of named) {
      const key = typeof r.key === 'string' ? r.key : String(r.key);
      refused.set(key, { key, questionRef: typeof r.questionRef === 'string' ? r.questionRef : null });
    }
    // flagged provisional with no row named is provisional still: the flag is what was decided when it was saved
    if (row.provisional && named.length === 0) refused.set(row.id, { key: `${source.kind} ${row.id}`, questionRef: null });
  }
  return [...refused.values()];
}

/**
 * Stage a voucher for the connector to pick up: the one way a voucher reaches
 * `finance.tally_vouchers`.
 *
 * **A voucher computed from a provisional row never reaches Tally** (ADR-0014,
 * the addendum of 2026-09-15), draft or not. The rule holds here, read from the
 * persisted row the voucher is the double entry of, so no caller can stage
 * around it: a voucher resting on a provisional row is refused with
 * `PROVISIONAL_OUTPUT_REFUSED`, naming every row, and one whose row is not
 * there is refused too. Callers still check first and skip staging, so that a
 * payment or an invoice on a provisional row is recorded as a draft rather than
 * refused; this is the check that holds when a caller forgets.
 */
export async function stageVoucher(tx: TenantTxLike, voucher: StagedVoucher): Promise<void> {
  const provisional = await provisionalBehind(tx, voucher.source);
  if (provisional.length > 0) throw new ProvisionalOutputRefused('tally_voucher', provisional);
  // `remote_id` is unique per tenant, so re-staging the same document is a
  // no-op rather than a second voucher. That is the cloud-side half of
  // deduplication; the other half is Tally seeing the same REMOTEID.
  await tx.query(
    `INSERT INTO finance.tally_vouchers (tenant_id, id, kind, xml, remote_id)
     VALUES (tenancy.current_tenant_id(), $1::uuid, $2, $3, $4)
     ON CONFLICT (tenant_id, remote_id) DO NOTHING`,
    [voucher.id, voucher.kind, voucher.xml, voucher.remoteId],
  );
}
