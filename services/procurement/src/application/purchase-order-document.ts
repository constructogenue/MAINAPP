import type { TxLike } from './approval-subject.js';
import { purchaseOrderLines, type PurchaseOrderLineView } from './purchase-order-lines.js';

/**
 * What a purchase order's PDF is rendered from (later-list item 13): the
 * order as the order page shows it — its number, vendor, state and date, its
 * lines and the totals this service priced — and nothing the page does not
 * show. `null` when there is no such order (RLS scopes it).
 */
export interface PurchaseOrderDocument {
  readonly id: string;
  readonly number: string;
  readonly state: string;
  readonly vendorName: string | null;
  /** The vendor's GSTIN and address as its record holds them (O-01): a vendor acts on an order that names it. */
  readonly vendorGstin: string | null;
  readonly vendorAddress: string | null;
  /** The retention held under this order, in basis points, when finance has recorded one (one per order, 0039). */
  readonly retentionRateBp: number | null;
  readonly projectId: string | null;
  readonly createdAt: string;
  readonly taxable: string;
  readonly gst: string;
  readonly gross: string;
  readonly lines: readonly PurchaseOrderLineView[];
}

export async function purchaseOrderForDocument(tx: TxLike, id: string): Promise<PurchaseOrderDocument | null> {
  const [row] = await tx.query<{
    id: string;
    number: string;
    state: string;
    vendor_name: string | null;
    vendor_gstin: string | null;
    vendor_address: string | null;
    retention_rate_bp: number | null;
    project_id: string | null;
    created_at: string;
    taxable: string;
    gst: string;
    gross: string;
  }>(
    `SELECT o.id, o.number, o.state, v.name AS vendor_name, v.gstin AS vendor_gstin, v.address AS vendor_address,
            h.retention_rate_bp, o.project_id,
            -- the day in India the order was raised, as its number's financial year is: the session's zone is UTC, so
            -- an order raised before 05:30 IST printed the day before (RPT-D-14)
            (o.created_at AT TIME ZONE 'Asia/Kolkata')::date::text AS created_at,
            o.taxable::text AS taxable, o.gst::text AS gst, o.gross::text AS gross
       FROM procurement.purchase_orders o
       LEFT JOIN procurement.vendors v ON v.tenant_id = o.tenant_id AND v.id = o.vendor_id
       LEFT JOIN procurement.retention_holdings h ON h.tenant_id = o.tenant_id AND h.purchase_order_id = o.id
      WHERE o.id = $1`,
    [id],
  );
  if (row === undefined) return null;
  const lines = (await purchaseOrderLines(tx, id)) ?? [];
  return {
    id: row.id,
    number: row.number,
    state: row.state,
    vendorName: row.vendor_name,
    vendorGstin: row.vendor_gstin,
    vendorAddress: row.vendor_address,
    retentionRateBp: row.retention_rate_bp,
    projectId: row.project_id,
    createdAt: row.created_at,
    taxable: row.taxable,
    gst: row.gst,
    gross: row.gross,
    lines,
  };
}
