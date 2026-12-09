import type { Paise } from '@cog/contracts';
import { excessBasisPoints } from '@cog/money';
import { finishPage, keyset, precedingFilter, type Page, type PageQuery } from '@cog/service-kit';
import type { TxLike } from './approval-subject.js';

/**
 * The rate library — every agreed rate on file, each with what was last
 * ordered against it (`docs/design/07-buying.html`, Buying › Rates: "agreed
 * rate against what was last ordered and what the BOQ carries").
 *
 * An item is one row of one active contract: a vendor, a trade, a
 * description, a rate and its dates. "Last ordered" is the newest order line
 * naming the same vendor and trade on a live order — keyed by id and by the
 * trade code the contract check itself matches on, never by the item's
 * description (the legacy's `LIKE '%…%'` identity is the thing this product
 * exists to not do). Where no line has been ordered, the row says so.
 *
 * `lastOrderedBoqItemId` is a pointer for the composition root: the BOQ cost
 * rate that line was raised from lives in projects, which this service does
 * not read (M1/D5). `excessBp` — last ordered against agreed — is the one
 * division, in `packages/money`, signed: above is positive.
 */
export interface RateLibraryRow {
  readonly itemId: string;
  readonly contractId: string;
  readonly contractNumber: string;
  readonly vendorId: string;
  readonly vendorName: string;
  readonly tradeCode: string;
  readonly description: string;
  readonly uom: string;
  readonly agreedRate: string;
  readonly validFrom: string;
  readonly validTo: string;
  readonly lastOrdered: {
    readonly orderId: string;
    readonly orderNumber: string;
    readonly unitRate: string;
    readonly on: string;
    readonly boqItemId: string | null;
  } | null;
  readonly excessBp: number | null;
}

export interface RateLibraryFilters {
  readonly vendorId?: string;
  readonly tradeCode?: string;
}

type LibraryRow = {
  item_id: string;
  contract_id: string;
  contract_number: string;
  vendor_id: string;
  vendor_name: string;
  trade_code: string;
  description: string;
  uom: string;
  contract_rate: string;
  valid_from: string;
  valid_to: string;
  order_id: string | null;
  order_number: string | null;
  unit_rate: string | null;
  ordered_on: string | null;
  boq_item_id: string | null;
  };

/**
 * Every active agreed rate and the line last ordered against it; `$1` a vendor, `$2` a trade, either null. `$3` is the
 * caller's project scope (ADR-0018), null for every project: the agreed rate is the firm's, the order last raised against
 * it is a project's, so a login narrowed to some projects sees the last one raised on them.
 */
const LIBRARY_SELECT = `SELECT i.id AS item_id, c.id AS contract_id, c.number AS contract_number,
            i.vendor_id, v.name AS vendor_name, i.trade_code, i.description, i.uom,
            i.contract_rate::text AS contract_rate,
            i.valid_from::text AS valid_from, i.valid_to::text AS valid_to,
            lo.order_id, lo.order_number, lo.unit_rate, lo.ordered_on, lo.boq_item_id
       FROM procurement.rate_contract_items i
       JOIN procurement.rate_contracts c ON c.tenant_id = i.tenant_id AND c.id = i.contract_id
       JOIN procurement.vendors v ON v.tenant_id = i.tenant_id AND v.id = i.vendor_id
       LEFT JOIN LATERAL (
         SELECT p.id AS order_id, p.number AS order_number, l.unit_rate::text AS unit_rate,
                /* ordered_on is the day in India the order was raised, not the session's UTC day (CF-RG-64) */
                ((p.created_at AT TIME ZONE 'Asia/Kolkata')::date)::text AS ordered_on, l.boq_item_id
           FROM procurement.purchase_order_lines l
           JOIN procurement.purchase_orders p ON p.tenant_id = l.tenant_id AND p.id = l.purchase_order_id
          WHERE p.vendor_id = i.vendor_id AND l.trade_code = i.trade_code AND p.state <> 'cancelled'
            AND ($3::uuid[] IS NULL OR p.project_id = ANY($3::uuid[]))
          ORDER BY p.created_at DESC, l.line_no DESC
          LIMIT 1
       ) lo ON TRUE
      WHERE c.status = 'active'
        AND ($1::uuid IS NULL OR i.vendor_id = $1)
        AND ($2::text IS NULL OR i.trade_code = $2)`;

/** The order the library is read in, as one key for the page cursor: trade, then item, then vendor. */
const SORT_KEY = `(i.trade_code || chr(31) || i.description || chr(31) || v.name)`;

function toRow(r: LibraryRow): RateLibraryRow {
  const agreed = BigInt(r.contract_rate) as Paise;
  const lastOrdered =
    r.order_id === null || r.order_number === null || r.unit_rate === null || r.ordered_on === null
      ? null
      : { orderId: r.order_id, orderNumber: r.order_number, unitRate: r.unit_rate, on: r.ordered_on, boqItemId: r.boq_item_id };
  return {
    itemId: r.item_id,
    contractId: r.contract_id,
    contractNumber: r.contract_number,
    vendorId: r.vendor_id,
    vendorName: r.vendor_name,
    tradeCode: r.trade_code,
    description: r.description,
    uom: r.uom,
    agreedRate: r.contract_rate,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    lastOrdered,
    excessBp: lastOrdered === null || agreed <= 0n ? null : excessBasisPoints(agreed, BigInt(lastOrdered.unitRate) as Paise),
  };
  }

export async function rateLibrary(
  tx: TxLike,
  filters: RateLibraryFilters,
  scope: readonly string[] | null,
): Promise<readonly RateLibraryRow[]> {
  const rows = await tx.query<LibraryRow>(
    `${LIBRARY_SELECT}
      ORDER BY i.trade_code, i.description, v.name`,
    [filters.vendorId ?? null, filters.tradeCode === undefined ? null : filters.tradeCode.toUpperCase(), scope === null ? null : [...scope]],
  );
  return rows.map(toRow);
}

/**
 * One page of the library, filtered in the query (later-list item 7): the
 * rate screen reads a page, never every row to filter it in the browser.
 * Keyset on trade, item and vendor, the order the screen has always shown.
 */
export async function rateLibraryPage(
  tx: TxLike,
  page: PageQuery,
  filters: RateLibraryFilters,
  scope: readonly string[] | null,
): Promise<Page<RateLibraryRow> & { readonly count: number; readonly position: number }> {
  const k = keyset(page, SORT_KEY, 'i.id', 'text', false, 4);
  const rows = await tx.query<LibraryRow & { sort_key: string }>(
    `${LIBRARY_SELECT.replace('SELECT i.id AS item_id,', `SELECT ${SORT_KEY} AS sort_key, i.id AS item_id,`)}
        AND ${k.where}
      ORDER BY ${k.orderBy}
      LIMIT $${String(4 + k.params.length)}`,
    [filters.vendorId ?? null, filters.tradeCode === undefined ? null : filters.tradeCode.toUpperCase(), scope === null ? null : [...scope], ...k.params, page.limit + 1],
  );
  const paged = finishPage(rows, page, (r) => ({ key: r.sort_key, id: r.item_id }));
  // How many active agreed rates the filters match (the page's `count`), and how many of them sort before the page's
  // first (its `position`, D-14), in one statement. The vendors join is there for the sort key (`SORT_KEY` reads the
  // vendor's name), which is the order `keyset` cut the page in; every row has its vendor, so it removes none.
  const first = paged.items[0];
  const before = precedingFilter(SORT_KEY, 'i.id', 'text', false, first === undefined ? undefined : { key: first.sort_key, id: first.item_id }, 3);
  const [counted] = await tx.query<{ n: number; position: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before.sql})::int AS position
       FROM procurement.rate_contract_items i
       JOIN procurement.rate_contracts c ON c.tenant_id = i.tenant_id AND c.id = i.contract_id
       JOIN procurement.vendors v ON v.tenant_id = i.tenant_id AND v.id = i.vendor_id
      WHERE c.status = 'active'
        AND ($1::uuid IS NULL OR i.vendor_id = $1)
        AND ($2::text IS NULL OR i.trade_code = $2)`,
    [filters.vendorId ?? null, filters.tradeCode === undefined ? null : filters.tradeCode.toUpperCase(), ...before.params],
  );
  return {
    items: paged.items.map(toRow),
    nextCursor: paged.nextCursor,
    prevCursor: paged.prevCursor,
    count: counted?.n ?? 0,
    position: counted?.position ?? 0,
  };
}

/**
 * What is over every row of the library: the stats the rate screen shows and
 * the filter menus it offers, each option with its count. Computed here, from
 * the whole library, so the screen reads a page and never every row.
 */
export function rateLibraryOverview(every: readonly RateLibraryRow[]): {
  summary: {
    above: number;
    neverOrdered: number;
    contracts: number;
    items: number;
    vendors: number;
    aboveItems: Array<{ description: string; excessBp: number }>;
    neverOrderedItems: Array<{ description: string }>;
  };
  facets: { trades: Array<{ code: string; count: number }>; vendors: Array<{ id: string; name: string; count: number }> };
} {
  const above = every.filter((r) => r.excessBp !== null && r.excessBp > 0);
  const never = every.filter((r) => r.lastOrdered === null);
  const trades = new Map<string, number>();
  const vendors = new Map<string, { name: string; count: number }>();
  for (const r of every) {
    trades.set(r.tradeCode, (trades.get(r.tradeCode) ?? 0) + 1);
    const v = vendors.get(r.vendorId);
    vendors.set(r.vendorId, { name: r.vendorName, count: (v?.count ?? 0) + 1 });
  }
  return {
    summary: {
      above: above.length,
      neverOrdered: never.length,
      contracts: new Set(every.map((r) => r.contractId)).size,
      items: every.length,
      vendors: vendors.size,
      aboveItems: above.slice(0, 20).map((r) => ({ description: r.description, excessBp: r.excessBp ?? 0 })),
      neverOrderedItems: never.slice(0, 20).map((r) => ({ description: r.description })),
    },
    facets: {
      trades: [...trades].map(([code, count]) => ({ code, count })).sort((a, b) => a.code.localeCompare(b.code)),
      vendors: [...vendors].map(([id, v]) => ({ id, name: v.name, count: v.count })).sort((a, b) => a.name.localeCompare(b.name)),
    },
  };
}

