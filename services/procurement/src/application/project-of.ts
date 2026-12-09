/**
 * Which project a record of this service belongs to (ADR-0018): the host's `authorize` asks before a route that
 * addresses one record runs, and answers 404 when the project is outside the caller's teams.
 *
 * `undefined`: no such record (or an id that cannot be one), left to the handler's own not-found. `null`: a record
 * that belongs to no project. A bill and a retention holding reach theirs through the order; an order raised for no project
 * (stock for the stores) belongs to none.
 */
interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PROCUREMENT_RECORD_KINDS = ['purchaseOrder', 'bill', 'retentionHolding', 'orderLine'] as const;
export type ProcurementRecordKind = (typeof PROCUREMENT_RECORD_KINDS)[number];

const SQL: Record<ProcurementRecordKind, string> = {
  purchaseOrder: `SELECT project_id FROM procurement.purchase_orders WHERE id = $1`,
  bill: `SELECT o.project_id FROM procurement.vendor_bills b
           JOIN procurement.purchase_orders o ON o.tenant_id = b.tenant_id AND o.id = b.purchase_order_id
          WHERE b.id = $1`,
  retentionHolding: `SELECT o.project_id FROM procurement.retention_holdings h
           JOIN procurement.purchase_orders o ON o.tenant_id = h.tenant_id AND o.id = h.purchase_order_id
          WHERE h.id = $1`,
  // the line a goods receipt delivers (J-05): its order's project
  orderLine: `SELECT o.project_id FROM procurement.purchase_order_lines l
           JOIN procurement.purchase_orders o ON o.tenant_id = l.tenant_id AND o.id = l.purchase_order_id
          WHERE l.id = $1`,
};

/** The project of one record of this service, read in the caller's transaction (tenant RLS applies). */
export async function projectOfProcurementRecord(tx: TxLike, kind: ProcurementRecordKind, id: string): Promise<string | null | undefined> {
  if (!UUID.test(id)) return undefined;
  const rows = await tx.query<{ project_id: string | null }>(SQL[kind], [id]);
  const row = rows[0];
  return row === undefined ? undefined : row.project_id;
}

/** The project of each order named (RPT-A-9); an order on no project is left out. */
export async function projectsOfOrders(tx: TxLike, orderIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
  if (orderIds.length === 0) return new Map();
  const rows = await tx.query<{ id: string; project_id: string }>(
    `SELECT id::text AS id, project_id::text AS project_id
       FROM procurement.purchase_orders
      WHERE id = ANY($1::uuid[]) AND project_id IS NOT NULL`,
    [[...orderIds]],
  );
  return new Map(rows.map((r) => [r.id, r.project_id]));
}
