import { randomUUID } from 'node:crypto';
import type { Paise, TenantContext } from '@cog/contracts';
import { excessBasisPoints } from '@cog/money';
import { finishPage, keyset, precedingFilter, type PageQuery } from '@cog/service-kit';
import type { TxLike } from './approval-subject.js';

/**
 * Vendor rate contracts — what THIS vendor charges for THIS trade, and the
 * deviation check that gives the table a point.
 *
 * The rung that was missing from a ladder that was otherwise complete: the trade
 * catalogue says what categories of work exist, the BOQ says what we quote the
 * client, a purchase order says what we actually pay, and nothing said what was
 * agreed in between. Found by the port ledger rather than by any document.
 *
 * **A replacement, not a port.** `rate-contracts.js` carries three defects that
 * make its behaviour the wrong thing to preserve:
 *
 * | Legacy | Why it is not ported |
 * |---|---|
 * | `getMatchingRateContractsForItem:273` splits the item name into words and scores `description.includes(word)`, then returns every match sorted by score | Which contract a purchase order is measured against is decided by string similarity. Matching here is an exact equality on vendor, trade and date, and returns one row or none |
 * | The same query filters on `c.status = 'Active'` and **never compares `valid_from`/`valid_to`**, which it stores and displays | An expired contract goes on matching forever. Validity is in the predicate here, and the exclusion constraint makes "the contracted rate" a function |
 * | `createRateContract:136` sets `const id = rcNumber` — the typed code IS the primary key, uppercased | Identity is a surrogate uuid; the number is a label somebody may correct |
 *
 * Every invented default is dropped rather than carried: `gst_pct 18`,
 * `min_qty 1`, `lead_days 3`, `valid_to '2026-12-31'`, `payment_terms
 * '30 Days Net'`, `category 'General'`, `uom 'Sq.Ft'`. The 18 is a statutory
 * value nobody has verified.
 */

const UNIQUE_VIOLATION = '23505';
const EXCLUSION_VIOLATION = '23P01';
const FK_VIOLATION = '23503';

export class RateContractNotFound extends Error {
  override readonly name = 'RateContractNotFound';
}

export class DuplicateContractNumber extends Error {
  override readonly name = 'DuplicateContractNumber';
}

/** Two rates for one vendor, one trade, one day. The exclusion constraint. */
export class OverlappingContractRate extends Error {
  override readonly name = 'OverlappingContractRate';
}

export class UnknownVendor extends Error {
  override readonly name = 'UnknownVendor';
}

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null
    ? (error as { code?: string }).code
    : undefined;
}

export interface RateContractItemInput {
  /** Uppercased here so `elec` and `ELEC` cannot become two rates. */
  readonly tradeCode: string;
  readonly description: string;
  readonly uom: string;
  /** PAISE, as the digit-only wire string. */
  readonly contractRate: string;
  readonly validFrom: string;
  readonly validTo: string;
}

export interface RateContractInput {
  readonly vendorId: string;
  readonly number: string;
  readonly title: string;
  readonly status?: 'draft' | 'active' | 'withdrawn' | undefined;
  readonly paymentTerms?: string | null | undefined;
  readonly notes?: string | undefined;
  readonly items: readonly RateContractItemInput[];
}

export interface RateContractItemRow {
  readonly id: string;
  readonly tradeCode: string;
  readonly description: string;
  readonly uom: string;
  readonly contractRatePaise: string;
  readonly validFrom: string;
  readonly validTo: string;
}

export interface RateContractRow {
  readonly id: string;
  readonly vendorId: string;
  readonly vendorName: string;
  readonly number: string;
  readonly title: string;
  readonly status: string;
  readonly paymentTerms: string | null;
  readonly notes: string;
  readonly items: readonly RateContractItemRow[];
}

// ------------------------------------------------------------------- reads --

export interface RateContractListFilters {
  readonly vendorId?: string;
  readonly tradeCode?: string;
  readonly status?: string;
}

export interface RateContractListPage {
  readonly items: readonly Omit<RateContractRow, 'items'>[];
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly count: number;
  /** Rows matching the filters that sort before the first item (D-14). */
  readonly position: number;
}

/**
 * Contracts, `number` ASC (the human-facing identifier is also the sort —
 * there is no `created_at` reason to prefer over it). `tradeCode` is not a
 * column on the contract — it is on its items — so that filter is an EXISTS,
 * not a join column: a contract can carry several trades and should appear
 * once, not once per matching item.
 */
export async function listRateContracts(
  tx: TxLike,
  page: PageQuery,
  filters: RateContractListFilters = {},
): Promise<RateContractListPage> {
  // No `WHERE tenant_id`: RLS applies it.
  const params: unknown[] = [filters.vendorId ?? null, filters.status ?? null, filters.tradeCode ?? null];
  const where = `($1::uuid IS NULL OR c.vendor_id = $1)
               AND ($2::text IS NULL OR c.status = $2)
               AND ($3::text IS NULL OR EXISTS (
                     SELECT 1 FROM procurement.rate_contract_items i
                      WHERE i.contract_id = c.id AND i.trade_code = $3
                   ))`;
  const k = keyset(page, 'c.number', 'c.id', 'text', false, params.length + 1);

  const rows = await tx.query<{
    id: string;
    vendor_id: string;
    vendor_name: string;
    number: string;
    title: string;
    status: string;
    payment_terms: string | null;
    notes: string;
  }>(
    `SELECT c.id, c.vendor_id, v.name AS vendor_name, c.number, c.title,
            c.status, c.payment_terms, c.notes
       FROM procurement.rate_contracts c
       JOIN procurement.vendors v ON v.tenant_id = c.tenant_id AND v.id = c.vendor_id
      WHERE ${where}
        AND ${k.where}
      ORDER BY ${k.orderBy}
      LIMIT $${params.length + k.params.length + 1}`,
    [...params, ...k.params, page.limit + 1],
  );
  const paged = finishPage(rows, page, (r) => ({ key: r.number, id: r.id }));
  const first = paged.items[0];
  const before = precedingFilter('c.number', 'c.id', 'text', false, first === undefined ? undefined : { key: first.number, id: first.id }, params.length + 1);
  const [counted] = await tx.query<{ n: number; position: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before.sql})::int AS position
       FROM procurement.rate_contracts c WHERE ${where}`,
    [...params, ...before.params],
  );
  return {
    items: paged.items.map((r) => ({
      id: r.id,
      vendorId: r.vendor_id,
      vendorName: r.vendor_name,
      number: r.number,
      title: r.title,
      status: r.status,
      paymentTerms: r.payment_terms,
      notes: r.notes,
    })),
    nextCursor: paged.nextCursor,
    prevCursor: paged.prevCursor,
    count: counted?.n ?? 0,
    position: counted?.position ?? 0,
  };
}

/** In-force count over every contract — the screen's stat, never one page. */
export async function activeRateContractCount(tx: TxLike): Promise<number> {
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM procurement.rate_contracts WHERE status = 'active'`,
  );
  return rows[0]?.n ?? 0;
}

/**
 * Agreed rates ending soon: the in-force contracts whose validity runs out
 * on or before `by`, counted as CONTRACTS (a contract carries several items
 * and ends once). The vendors screen's stat and the sidebar's count — a
 * deadline with a name attached, in place of "rates agreed this quarter",
 * which nobody acted on (VALUE-MAP, Buying › Vendors).
 */
export async function rateContractsEndingBy(tx: TxLike, by: string): Promise<number> {
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM procurement.rate_contracts c
      WHERE c.status = 'active'
        AND EXISTS (SELECT 1 FROM procurement.rate_contract_items i
                     WHERE i.tenant_id = c.tenant_id AND i.contract_id = c.id
                       AND i.valid_to >= (now() AT TIME ZONE 'Asia/Kolkata')::date AND i.valid_to <= $1::date)`,
    [by],
  );
  return rows[0]?.n ?? 0;
}

export async function getRateContract(tx: TxLike, id: string): Promise<RateContractRow> {
  const rows = await tx.query<{
    id: string;
    vendor_id: string;
    vendor_name: string;
    number: string;
    title: string;
    status: string;
    payment_terms: string | null;
    notes: string;
  }>(
    `SELECT c.id, c.vendor_id, v.name AS vendor_name, c.number, c.title,
            c.status, c.payment_terms, c.notes
       FROM procurement.rate_contracts c
       JOIN procurement.vendors v ON v.tenant_id = c.tenant_id AND v.id = c.vendor_id
      WHERE c.id = $1`,
    [id],
  );
  const head = rows[0];
  if (head === undefined) throw new RateContractNotFound(id);

  const items = await tx.query<{
    id: string;
    trade_code: string;
    description: string;
    uom: string;
    contract_rate: string;
    valid_from: string;
    valid_to: string;
  }>(
    `SELECT id, trade_code, description, uom, contract_rate::text AS contract_rate,
            valid_from::text AS valid_from, valid_to::text AS valid_to
       FROM procurement.rate_contract_items
      WHERE contract_id = $1
      ORDER BY trade_code, valid_from`,
    [id],
  );

  return {
    id: head.id,
    vendorId: head.vendor_id,
    vendorName: head.vendor_name,
    number: head.number,
    title: head.title,
    status: head.status,
    paymentTerms: head.payment_terms,
    notes: head.notes,
    items: items.map((i) => ({
      id: i.id,
      tradeCode: i.trade_code,
      description: i.description,
      uom: i.uom,
      contractRatePaise: i.contract_rate,
      validFrom: i.valid_from,
      validTo: i.valid_to,
    })),
  };
}

// ------------------------------------------------------------------ writes --

export async function createRateContract(
  tx: TxLike,
  ctx: TenantContext,
  input: RateContractInput,
): Promise<{ readonly id: string }> {
  const id = randomUUID();

  try {
    await tx.query(
      `INSERT INTO procurement.rate_contracts
         (tenant_id, id, vendor_id, number, title, status, payment_terms, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        ctx.tenantId,
        id,
        input.vendorId,
        input.number.trim(),
        input.title.trim(),
        input.status ?? 'draft',
        // NULL, never '30 Days Net'.
        input.paymentTerms ?? null,
        input.notes ?? '',
        ctx.principal.id,
      ],
    );
  } catch (error) {
    if (codeOf(error) === UNIQUE_VIOLATION) throw new DuplicateContractNumber(input.number);
    if (codeOf(error) === FK_VIOLATION) throw new UnknownVendor(input.vendorId);
    throw error;
  }

  await replaceItems(tx, ctx, id, input.vendorId, input.items);
  return { id };
}

export async function updateRateContract(
  tx: TxLike,
  ctx: TenantContext,
  id: string,
  input: Omit<RateContractInput, 'vendorId'>,
): Promise<void> {
  let rows: Array<{ vendor_id: string }>;
  try {
    rows = await tx.query<{ vendor_id: string }>(
      `UPDATE procurement.rate_contracts
          SET number = $2, title = $3, status = $4, payment_terms = $5, notes = $6
        WHERE id = $1
        RETURNING vendor_id`,
      [
        id,
        input.number.trim(),
        input.title.trim(),
        input.status ?? 'draft',
        input.paymentTerms ?? null,
        input.notes ?? '',
      ],
    );
  } catch (error) {
    // as a new contract says it: this was the generic conflict once a screen could reach it
    if (codeOf(error) === UNIQUE_VIOLATION) throw new DuplicateContractNumber(input.number);
    throw error;
  }
  const row = rows[0];
  if (row === undefined) throw new RateContractNotFound(id);

  await replaceItems(tx, ctx, id, row.vendor_id, input.items);
}

/**
 * Rates are replaced, which is safe here because the exclusion constraint is checked at statement end. A rate that is still there
 * (one trade, one period) keeps its row: an order line's link to it is ON DELETE SET NULL, so deleting and re-inserting it, which a
 * status change or a retitle did, lost which rate every past line was priced under.
 */
async function replaceItems(
  tx: TxLike,
  ctx: TenantContext,
  contractId: string,
  vendorId: string,
  items: readonly RateContractItemInput[],
): Promise<void> {
  const held = await tx.query<{ id: string; trade_code: string; valid_from: string; valid_to: string }>(
    `SELECT id, trade_code, valid_from::text AS valid_from, valid_to::text AS valid_to
       FROM procurement.rate_contract_items WHERE contract_id = $1`,
    [contractId],
  );
  const keyOf = (trade: string, from: string, to: string): string => `${trade.trim().toUpperCase()}|${from}|${to}`;
  const kept = new Map(held.map((h) => [keyOf(h.trade_code, h.valid_from, h.valid_to), h.id]));
  const wanted = new Set(items.map((i) => keyOf(i.tradeCode, i.validFrom, i.validTo)));
  for (const [key, id] of kept) {
    if (!wanted.has(key)) await tx.query(`DELETE FROM procurement.rate_contract_items WHERE id = $1`, [id]);
  }

  for (const item of items) {
    const same = kept.get(keyOf(item.tradeCode, item.validFrom, item.validTo));
    if (same !== undefined) {
      await tx.query(
        `UPDATE procurement.rate_contract_items SET description = $2, uom = $3, contract_rate = $4 WHERE id = $1`,
        [same, item.description.trim(), item.uom.trim(), item.contractRate],
      );
      continue;
    }
    try {
      await tx.query(
        `INSERT INTO procurement.rate_contract_items
           (tenant_id, id, contract_id, vendor_id, trade_code, description, uom,
            contract_rate, valid_from, valid_to)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          ctx.tenantId,
          randomUUID(),
          contractId,
          vendorId,
          // Uppercased HERE, not asked of the caller. `projects.trade_packages`
          // uppercases its codes the same way, and a lowercase code on this side
          // would simply never match — a deviation check that silently finds
          // nothing looks exactly like a feature nobody uses.
          item.tradeCode.trim().toUpperCase(),
          item.description.trim(),
          item.uom.trim(),
          item.contractRate,
          item.validFrom,
          item.validTo,
        ],
      );
    } catch (error) {
      if (codeOf(error) === EXCLUSION_VIOLATION) {
        throw new OverlappingContractRate(
          `${item.tradeCode.toUpperCase()} already has a contracted rate for this vendor ` +
            `covering ${item.validFrom} to ${item.validTo}`,
        );
      }
      throw error;
    }
  }
}

export async function deleteRateContract(tx: TxLike, id: string): Promise<void> {
  const rows = await tx.query<{ id: string }>(
    `DELETE FROM procurement.rate_contracts WHERE id = $1 RETURNING id`,
    [id],
  );
  if (rows[0] === undefined) throw new RateContractNotFound(id);
}

// -------------------------------------------------------- the deviation check --

export interface ResolvedRate {
  readonly itemId: string;
  readonly contractRatePaise: string;
}

/**
 * The contract an order line is measured against (RPT-D-24). It ran only when a line named a trade, and an order raised
 * from the BOQ never did, so a contracted rate was bypassed exactly where most orders come from; units were never compared.
 *
 * By the line's trade, typed or (raised from the BOQ) its BOQ section's trade package, which the composition root maps: the
 * vendor's active, in-date item of that trade in the line's unit (`rate_contract_items_no_overlap` lets one item cover a
 * vendor, trade and day, so there is one or none). A line naming no trade: the vendor's one active, in-date item of the same
 * description and unit, when there is exactly one (two would be a guess). A unit that differs is never compared: a rate a
 * metre against one a running foot says nothing about either. A line with no unit (one written before units were kept, O-01)
 * has none to differ, and is measured against the item whatever its unit, as it was before units were compared.
 */
export async function resolveContractForLine(
  tx: TxLike,
  vendorId: string,
  line: { readonly tradeCode: string | null; readonly description: string; readonly uom: string | null },
  onDate: string,
): Promise<ResolvedRate | null> {
  const trade = line.tradeCode === null ? null : line.tradeCode.toUpperCase();
  const rows = await tx.query<{ id: string; contract_rate: string }>(
    `SELECT i.id, i.contract_rate::text AS contract_rate
       FROM procurement.rate_contract_items i
       JOIN procurement.rate_contracts c
         ON c.tenant_id = i.tenant_id AND c.id = i.contract_id
      WHERE i.vendor_id = $1
        AND c.status = 'active'
        AND $2::date BETWEEN i.valid_from AND i.valid_to
        AND ($3::text IS NULL OR i.trade_code = $3)
        AND ($3::text IS NOT NULL OR lower(btrim(i.description)) = lower(btrim($4)))
        AND ($5::text IS NULL OR lower(btrim(i.uom)) = lower(btrim($5)))
      ORDER BY i.id`,
    [vendorId, onDate, trade, line.description, line.uom],
  );
  const pick = (r: { id: string; contract_rate: string }): ResolvedRate => ({ itemId: r.id, contractRatePaise: r.contract_rate });
  const first = rows[0];
  if (first === undefined) return null;
  // by trade, the one item there is; by description, only when it is the only one
  return trade !== null || rows.length === 1 ? pick(first) : null;
}

/** How many of an order's lines are priced above the rate they were measured against (RPT-D-24): approving them asks why. */
export async function linesAboveContract(tx: TxLike, purchaseOrderId: string): Promise<number> {
  const [row] = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM procurement.purchase_order_lines
      WHERE purchase_order_id = $1 AND contracted_unit_rate IS NOT NULL AND unit_rate > contracted_unit_rate`,
    [purchaseOrderId],
  );
  return row?.n ?? 0;
}

export interface RateDeviation {
  readonly purchaseOrderId: string;
  readonly purchaseOrderNumber: string;
  readonly vendorName: string;
  readonly lineNo: number;
  readonly description: string;
  /** The line's trade, or the measured contract item's; null once that item is gone (`rateDeviation.tradeCode`). */
  readonly tradeCode: string | null;
  readonly contractedUnitRatePaise: string;
  readonly actualUnitRatePaise: string;
  /** Positive means priced ABOVE contract. Basis points. */
  readonly excessBp: number;
}

export interface RateDeviationFilters {
  readonly vendorId?: string;
  readonly tradeCode?: string;
  /** One order's lines — the approvals pane's "Rates" row. */
  readonly purchaseOrderId?: string;
  /** The caller's project scope (ADR-0018): `null` reaches every project; otherwise lines of these projects' orders. */
  readonly scope: readonly string[] | null;
}

export interface RateDeviationListPage {
  readonly items: readonly RateDeviation[];
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly count: number;
  /** Rows matching the filters that sort before the first item (D-14). */
  readonly position: number;
}

/**
 * Every purchase-order line priced above its contracted rate.
 *
 * The reason the tables exist. A rate contract nobody compares against is a
 * filing cabinet; this is the query that makes it a control.
 *
 * Lines with no `contracted_unit_rate` are absent from this list rather than
 * reported as compliant — there was nothing to compare, which is a different
 * statement from "the price was fine".
 *
 * This is a computed join, not a table with its own `created_at` — it pages
 * on the ORDER's `created_at`, tiebroken by the LINE's own id (the line has
 * one; the order does not distinguish its lines from each other otherwise).
 */
export async function listRateDeviations(
  tx: TxLike,
  page: PageQuery,
  filters: RateDeviationFilters,
): Promise<RateDeviationListPage> {
  const params: unknown[] = [
    filters.vendorId ?? null,
    filters.tradeCode ?? null,
    filters.purchaseOrderId ?? null,
    filters.scope === null ? null : [...filters.scope],
  ];
  // a line's trade is the one it names, or, for a line that names none (measured by its description, RPT-D-24), the trade of
  // the contract item it was measured against, stamped with its rate: a deviation always says which trade's rate it is over
  const trade = `COALESCE(l.trade_code, i.trade_code)`;
  const where = `($1::uuid IS NULL OR p.vendor_id = $1)
               AND ($2::text IS NULL OR ${trade} = $2)
               AND ($3::uuid IS NULL OR l.purchase_order_id = $3)
               AND ($4::uuid[] IS NULL OR p.project_id = ANY($4::uuid[]))
               AND l.contracted_unit_rate IS NOT NULL
               AND l.unit_rate > l.contracted_unit_rate`;
  const k = keyset(page, 'p.created_at', 'l.id', 'timestamptz', true, params.length + 1);

  const rows = await tx.query<{
    purchase_order_id: string;
    number: string;
    vendor_name: string;
    line_no: number;
    description: string;
    trade_code: string | null;
    contracted_unit_rate: string;
    unit_rate: string;
    created_at: string;
    line_id: string;
  }>(
    `SELECT l.purchase_order_id, p.number, v.name AS vendor_name, l.line_no,
            l.description, ${trade} AS trade_code,
            l.contracted_unit_rate::text AS contracted_unit_rate,
            l.unit_rate::text AS unit_rate,
            p.created_at::text AS created_at, l.id AS line_id
       FROM procurement.purchase_order_lines l
       JOIN procurement.purchase_orders p
         ON p.tenant_id = l.tenant_id AND p.id = l.purchase_order_id
       JOIN procurement.vendors v ON v.tenant_id = p.tenant_id AND v.id = p.vendor_id
       LEFT JOIN procurement.rate_contract_items i ON i.tenant_id = l.tenant_id AND i.id = l.rate_contract_item_id
      WHERE ${where}
        AND ${k.where}
      ORDER BY ${k.orderBy}
      LIMIT $${params.length + k.params.length + 1}`,
    [...params, ...k.params, page.limit + 1],
  );
  const paged = finishPage(rows, page, (r) => ({ key: r.created_at, id: r.line_id }));
  const first = paged.items[0];
  const before = precedingFilter('p.created_at', 'l.id', 'timestamptz', true, first === undefined ? undefined : { key: first.created_at, id: first.line_id }, params.length + 1);
  const [counted] = await tx.query<{ n: number; position: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before.sql})::int AS position
       FROM procurement.purchase_order_lines l
       JOIN procurement.purchase_orders p
         ON p.tenant_id = l.tenant_id AND p.id = l.purchase_order_id
       LEFT JOIN procurement.rate_contract_items i ON i.tenant_id = l.tenant_id AND i.id = l.rate_contract_item_id
      WHERE ${where}`,
    [...params, ...before.params],
  );
  return {
    items: paged.items.map((r) => ({
      purchaseOrderId: r.purchase_order_id,
      purchaseOrderNumber: r.number,
      vendorName: r.vendor_name,
      lineNo: r.line_no,
      description: r.description,
      tradeCode: r.trade_code,
      contractedUnitRatePaise: r.contracted_unit_rate,
      actualUnitRatePaise: r.unit_rate,
      // The one division, in `packages/money`, exact and truncated toward zero.
      excessBp: excessBasisPoints(
        BigInt(r.contracted_unit_rate) as Paise,
        BigInt(r.unit_rate) as Paise,
      ),
    })),
    nextCursor: paged.nextCursor,
    prevCursor: paged.prevCursor,
    count: counted?.n ?? 0,
    position: counted?.position ?? 0,
  };
}
