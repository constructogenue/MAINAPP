import { randomUUID } from 'node:crypto';
import { add, compare, formatIndianRupees, fromWire, sub, toWire } from '@cog/money';
import type { TenantContext } from '@cog/contracts';
import { finishPage, keyset, precedingFilter, type PageQuery } from '@cog/service-kit';
import type { TxLike } from './approval-subject.js';

/**
 * What a vendor may see and do about its OWN orders.
 *
 * Every function here takes a `vendorId` and filters on it. That is not
 * belt-and-braces on top of row-level security: RLS scopes to the **tenant**,
 * and a vendor and the staff who raised its order are in the same tenant. So
 * tenant isolation contributes nothing to this control, and M1/D3 is explicit
 * that intra-tenant authorisation is a **separate control**. This module is
 * that control's data half; the host route is the half that decides which
 * vendor id to pass.
 *
 * **No TDS, no retention and no payment figure is returned by anything here.**
 * The vendor portal's money views are CA-01..CA-08 and are not built. What a
 * vendor sees of an order is what was ordered from them and what it came to
 * before any deduction — `gross` is `taxable + gst` (PO-23).
 */

export interface VendorOrder {
  readonly id: string;
  readonly number: string;
  readonly state: string;
  readonly taxable: string;
  readonly gst: string;
  readonly gross: string;
  readonly createdAt: string;
  readonly acceptance: string | null;
}

export interface VendorOrderListPage {
  readonly items: readonly VendorOrder[];
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly count: number;
  /** Rows matching the filters that sort before the first item (D-14). */
  readonly position: number;
  /** Over every order of the vendor's: those with no answer recorded. */
  readonly summary: { readonly unanswered: number };
}

/**
 * The orders issued to a vendor login's linked vendors.
 *
 * `vendorIds` — plural, from `PrincipalScope.subjectIds` — never a single id
 * from the request: the scoping is the LINK, resolved once by the host before
 * this runs, and this filters on the whole set with one `= ANY(...)` rather
 * than a loop of single-vendor reads, which is what let each read carry its
 * own cursor and count in the first place.
 */
export async function listOrdersForVendor(
  tx: TxLike,
  vendorIds: readonly string[],
  page: PageQuery,
): Promise<VendorOrderListPage> {
  const k = keyset(page, 'o.created_at', 'o.id', 'timestamptz', true, 2);
  const rows = await tx.query<{
    id: string;
    number: string;
    state: string;
    taxable: string;
    gst: string;
    gross: string;
    created_at: string;
    acceptance: string | null;
  }>(
    `SELECT o.id, o.number, o.state,
            o.taxable::text AS taxable, o.gst::text AS gst, o.gross::text AS gross,
            o.created_at::text AS created_at,
            (SELECT a.decision
               FROM procurement.purchase_order_acceptances a
              WHERE a.purchase_order_id = o.id
                AND ${CURRENT_ANSWER}
              ORDER BY a.decided_at DESC
              LIMIT 1) AS acceptance
       FROM procurement.purchase_orders o
      WHERE o.vendor_id = ANY($1::uuid[])
        AND o.state = 'approved'
        AND ${k.where}
      ORDER BY ${k.orderBy}
      LIMIT $${2 + k.params.length}`,
    [[...vendorIds], ...k.params, page.limit + 1],
  );
  const paged = finishPage(rows, page, (r) => ({ key: r.created_at, id: r.id }));
  const first = paged.items[0];
  const before = precedingFilter('o.created_at', 'o.id', 'timestamptz', true, first === undefined ? undefined : { key: first.created_at, id: first.id }, 2);
  // Over every order issued to this vendor, never the page: the answer still owed
  // is an order with no answer to what it says now.
  const [counted] = await tx.query<{ n: number; position: number; unanswered: number }>(
    `SELECT count(*)::int AS n,
            count(*) FILTER (WHERE ${before.sql})::int AS position,
            count(*) FILTER (WHERE NOT EXISTS (
              SELECT 1 FROM procurement.purchase_order_acceptances a
               WHERE a.purchase_order_id = o.id AND ${CURRENT_ANSWER}
            ))::int AS unanswered
       FROM procurement.purchase_orders o
      WHERE o.vendor_id = ANY($1::uuid[]) AND o.state = 'approved'`,
    [[...vendorIds], ...before.params],
  );
  return {
    items: paged.items.map((r) => ({
      id: r.id,
      number: r.number,
      state: r.state,
      taxable: r.taxable,
      gst: r.gst,
      gross: r.gross,
      createdAt: r.created_at,
      acceptance: r.acceptance,
    })),
    nextCursor: paged.nextCursor,
    prevCursor: paged.prevCursor,
    count: counted?.n ?? 0,
    position: counted?.position ?? 0,
    summary: { unanswered: counted?.unanswered ?? 0 },
  };
}

/**
 * Which of a portal login's vendors an order was issued to, or `null` for an
 * order issued to none of them.
 *
 * A vendor login may be linked to several vendors, and every list in the
 * portal reads across all of them. A write about one order must act as the
 * vendor that order belongs to. Acting as `subjectIds[0]`, the link with the
 * lowest vendor id, refused every acceptance and every bill for the others
 * (CF-RG-44).
 */
export async function vendorOfOrderInScope(
  tx: TxLike,
  purchaseOrderId: string,
  vendorIds: readonly string[],
): Promise<string | null> {
  if (vendorIds.length === 0) return null;
  const rows = await tx.query<{ vendor_id: string }>(
    `SELECT vendor_id::text AS vendor_id FROM procurement.purchase_orders
      WHERE id = $1 AND vendor_id = ANY($2::uuid[])`,
    [purchaseOrderId, [...vendorIds]],
  );
  return rows[0]?.vendor_id ?? null;
}

/** The lines of one of that vendor's orders, or `null` if it is not theirs. */
export async function orderLinesForVendor(
  tx: TxLike,
  vendorId: string,
  purchaseOrderId: string,
): Promise<ReadonlyArray<Record<string, unknown>> | null> {
  // The vendor id is in the WHERE clause of the ownership check, not applied
  // afterwards in the caller. A filter applied after a read has already
  // happened is not an access control.
  // And only an order issued to them (CF-PTL-02): what has not been approved is not theirs to read yet.
  const owner = await tx.query<{ id: string }>(
    `SELECT id FROM procurement.purchase_orders WHERE id = $1 AND vendor_id = $2 AND state = 'approved'`,
    [purchaseOrderId, vendorId],
  );
  if (owner[0] === undefined) return null;

  const rows = await tx.query<{
    line_no: number;
    description: string;
    hsn_sac: string;
    quantity_micros: string;
    unit_rate: string;
    gst_rate_bp: number;
  }>(
    `SELECT line_no, description, hsn_sac, quantity_micros::text AS quantity_micros,
            unit_rate::text AS unit_rate, gst_rate_bp
       FROM procurement.purchase_order_lines
      WHERE purchase_order_id = $1
      ORDER BY line_no`,
    [purchaseOrderId],
  );
  return rows.map((r) => ({
    lineNo: r.line_no,
    description: r.description,
    hsnSac: r.hsn_sac,
    quantityMicros: r.quantity_micros,
    unitRate: r.unit_rate,
    gstRate: r.gst_rate_bp,
  }));
}

/** An answer counts while the order is on the round it answered (migration 0130). */
const CURRENT_ANSWER = `(a.approval_round IS NULL OR a.approval_round = o.approval_round)`;

const NOT_ISSUED = 'This order has not been issued to you, so there is nothing to answer or bill yet.';

export class VendorPortalRefused extends Error {
  override readonly name = 'VendorPortalRefused';
}

/**
 * The order is not this vendor's at the moment of the write: the host's scope check found it theirs, and the order's
 * vendor changed before the insert. Answered as not here, like the scope check itself (CF-RG-41), not as a conflict.
 */
export class VendorOrderNotTheirs extends Error {
  override readonly name = 'VendorOrderNotTheirs';
}

/**
 * Record a vendor's answer to an order.
 *
 * Append-only: an acceptance and a later rejection are two facts. A vendor may
 * only answer an order that was issued to them: approved, and theirs. An order
 * staff can still edit or cancel is not one they can be held to (CF-PTL-02). The
 * order is locked, so it cannot move between the check and the answer.
 */
export async function recordAcceptance(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    readonly vendorId: string;
    readonly purchaseOrderId: string;
    readonly decision: 'accepted' | 'rejected';
    readonly remarks?: string | undefined;
  },
): Promise<{ id: string; decision: string }> {
  const order = await lockVendorOrder(tx, input.purchaseOrderId, input.vendorId);
  if (order.state !== 'approved') throw new VendorPortalRefused(NOT_ISSUED);
  // A bill is a claim under the order: having sent one, a vendor has acted on it, and a decline would leave a payable behind that
  // nothing on the staff side shows was disowned.
  if (input.decision === 'rejected' && compare(fromWire(await billedAgainst(tx, input.purchaseOrderId)), fromWire('0')) > 0) {
    throw new VendorPortalRefused('You have billed against this order, so it can no longer be declined.');
  }
  const id = randomUUID();
  await tx.query(
    `INSERT INTO procurement.purchase_order_acceptances
       (tenant_id, id, purchase_order_id, vendor_id, decision, remarks, decided_by, approval_round)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      ctx.tenantId,
      id,
      input.purchaseOrderId,
      input.vendorId,
      input.decision,
      input.remarks ?? '',
      ctx.principal.id,
      order.approval_round,
    ],
  );
  return { id, decision: input.decision };
}

export interface VendorBill {
  readonly id: string;
  readonly purchaseOrderId: string;
  readonly billNumber: string;
  readonly amountClaimed: string;
  readonly periodFrom: string | null;
  readonly periodTo: string | null;
  readonly narrative: string;
  readonly state: string;
  readonly submittedAt: string;
  readonly dueOn: string | null;
  readonly paidOn: string | null;
}

export interface VendorBillListPage {
  readonly items: readonly VendorBill[];
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly count: number;
  /** Rows matching the filters that sort before the first item (D-14). */
  readonly position: number;
}

/** Bills submitted against a vendor login's linked vendors — see `listOrdersForVendor`. */
export async function listBillsForVendor(
  tx: TxLike,
  vendorIds: readonly string[],
  page: PageQuery,
): Promise<VendorBillListPage> {
  const k = keyset(page, 'vendor_bills.submitted_at', 'id', 'timestamptz', true, 2);
  const rows = await tx.query<{
    id: string;
    purchase_order_id: string;
    bill_number: string;
    amount_claimed: string;
    period_from: string | null;
    period_to: string | null;
    narrative: string;
    state: string;
    submitted_at: string;
    due_on: string | null;
    paid_on: string | null;
    return_reason: string | null;
  }>(
    `SELECT id, purchase_order_id, bill_number, amount_claimed::text AS amount_claimed,
            period_from::text AS period_from, period_to::text AS period_to,
            narrative, state, submitted_at::text AS submitted_at,
            due_on::text AS due_on, paid_on::text AS paid_on, return_reason
       FROM procurement.vendor_bills
      WHERE vendor_id = ANY($1::uuid[])
        AND ${k.where}
      ORDER BY ${k.orderBy}
      LIMIT $${2 + k.params.length}`,
    [[...vendorIds], ...k.params, page.limit + 1],
  );
  const paged = finishPage(rows, page, (r) => ({ key: r.submitted_at, id: r.id }));
  const first = paged.items[0];
  const before = precedingFilter('vendor_bills.submitted_at', 'id', 'timestamptz', true, first === undefined ? undefined : { key: first.submitted_at, id: first.id }, 2);
  const [counted] = await tx.query<{ n: number; position: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before.sql})::int AS position
       FROM procurement.vendor_bills WHERE vendor_id = ANY($1::uuid[])`,
    [[...vendorIds], ...before.params],
  );
  return {
    items: paged.items.map((r) => ({
      id: r.id,
      purchaseOrderId: r.purchase_order_id,
      billNumber: r.bill_number,
      amountClaimed: r.amount_claimed,
      periodFrom: r.period_from,
      periodTo: r.period_to,
      narrative: r.narrative,
      state: r.state,
      submittedAt: r.submitted_at,
      dueOn: r.due_on,
      paidOn: r.paid_on,
      returnReason: r.return_reason,
    })),
    nextCursor: paged.nextCursor,
    prevCursor: paged.prevCursor,
    count: counted?.n ?? 0,
    position: counted?.position ?? 0,
  };
}

/**
 * Submit a running-account bill against an order.
 *
 * **`amountClaimed` is stored exactly as submitted and nothing derives from
 * it.** No TDS is computed, nothing is netted, and there is no approved-amount
 * column for a later step to fill in — those are CA-01..CA-08. A claim is a
 * statement by the vendor about what the work is worth.
 *
 * **What it may be a claim against is the rule here.** An order issued to this vendor and
 * accepted by them (CF-PTL-03), and no more in all than the order is worth (RPT-F-6, J-06):
 * a bill finance could pay several times over is a bill nothing stands behind. The order is
 * locked first, so two bills cannot both read what is left and both take it.
 */
export async function submitBill(
  tx: TxLike,
  ctx: TenantContext,
  input: {
    readonly vendorId: string;
    readonly purchaseOrderId: string;
    readonly billNumber: string;
    /**
     * The canonical wire string of paise.
     *
     * Parsed HERE rather than by the caller, because the caller is
     * `services/host` and the host has no `@cog/money` dependency at all — it
     * must not be able to handle a monetary value, not even to convert one.
     * `fromWire` throws on anything non-canonical rather than coercing it.
     */
    readonly amountClaimedWire: string;
    readonly periodFrom?: string | undefined;
    readonly periodTo?: string | undefined;
    readonly narrative?: string | undefined;
  },
): Promise<{ id: string; billNumber: string }> {
  const claimed = fromWire(input.amountClaimedWire);
  const order = await lockVendorOrder(tx, input.purchaseOrderId, input.vendorId);
  if (order.state !== 'approved') throw new VendorPortalRefused(NOT_ISSUED);
  const [answer] = await tx.query<{ decision: string }>(
    `SELECT a.decision FROM procurement.purchase_order_acceptances a
       JOIN procurement.purchase_orders o ON o.tenant_id = a.tenant_id AND o.id = a.purchase_order_id
      WHERE a.purchase_order_id = $1 AND ${CURRENT_ANSWER}
      ORDER BY a.decided_at DESC
      LIMIT 1`,
    [input.purchaseOrderId],
  );
  if (answer?.decision !== 'accepted') {
    throw new VendorPortalRefused(
      answer === undefined ? 'Accept this order before you bill against it.' : 'You declined this order, so it cannot be billed.',
    );
  }
  // One invoice is one bill, however its number was typed (D-03). The UNIQUE on the column compares it exactly, so `qa/inv/045`
  // beside `QA/INV/045` was a second payable for one invoice. Not an index on the lowered number: bills already held in two
  // cases would stop the migration, so the rule is here, serialised on the number, and the message names the one on file.
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`vendor-bill:${ctx.tenantId}:${input.vendorId}:${input.billNumber.trim().toLowerCase()}`]);
  const [same] = await tx.query<{ bill_number: string }>(
    `SELECT bill_number FROM procurement.vendor_bills WHERE vendor_id = $1 AND lower(bill_number) = lower($2) LIMIT 1`,
    [input.vendorId, input.billNumber.trim()],
  );
  if (same !== undefined) throw new VendorPortalRefused(`you have already submitted bill ${same.bill_number}`);

  const billed = fromWire(await billedAgainst(tx, input.purchaseOrderId));
  const worth = fromWire(order.gross);
  if (compare(add(billed, claimed), worth) > 0) {
    throw new VendorPortalRefused(
      `This bill would take what is billed to ${formatIndianRupees(toWire(add(billed, claimed)))}, against an order of ${formatIndianRupees(order.gross)}. ` +
        `${formatIndianRupees(toWire(sub(worth, billed)))} of it is left to bill.`,
    );
  }

  const id = randomUUID();
  try {
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO procurement.vendor_bills
         (tenant_id, id, purchase_order_id, vendor_id, bill_number, amount_claimed,
          period_from, period_to, narrative, submitted_by)
       SELECT $1, $2, o.id, o.vendor_id, $4, $5, $6, $7, $8, $9
         FROM procurement.purchase_orders o
        WHERE o.id = $3 AND o.vendor_id = $10
       RETURNING id`,
      [
        ctx.tenantId,
        id,
        input.purchaseOrderId,
        input.billNumber,
        toWire(claimed),
        input.periodFrom ?? null,
        input.periodTo ?? null,
        input.narrative ?? '',
        ctx.principal.id,
        input.vendorId,
      ],
    );
    if (inserted[0] === undefined) {
      throw new VendorOrderNotTheirs('that order is not here');
    }
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new VendorPortalRefused(`you have already submitted bill ${input.billNumber}`);
    }
    throw error;
  }
  return { id, billNumber: input.billNumber };
}

/** This vendor's order, locked: the host's scope check found it theirs, and it may have moved since (CF-RG-41). */
async function lockVendorOrder(
  tx: TxLike,
  purchaseOrderId: string,
  vendorId: string,
): Promise<{ state: string; gross: string; approval_round: number }> {
  const [order] = await tx.query<{ state: string; gross: string; approval_round: number }>(
    `SELECT state, gross::text AS gross, approval_round
       FROM procurement.purchase_orders
      WHERE id = $1 AND vendor_id = $2
      FOR UPDATE`,
    [purchaseOrderId, vendorId],
  );
  if (order === undefined) throw new VendorOrderNotTheirs('that order is not here');
  return order;
}

/** What stands billed against an order, as the wire string: every bill but one sent back. */
export async function billedAgainst(tx: TxLike, purchaseOrderId: string): Promise<string> {
  const [row] = await tx.query<{ billed: string }>(
    `SELECT COALESCE(SUM(amount_claimed), 0)::text AS billed
       FROM procurement.vendor_bills
      WHERE purchase_order_id = $1 AND state <> 'returned'`,
    [purchaseOrderId],
  );
  return row?.billed ?? '0';
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}
