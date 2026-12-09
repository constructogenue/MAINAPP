import type { TenantTx } from '@cog/service-kit';

/**
 * A record's number, for a reader who is shown it in place of its id (N-19): an order's, a variation's, a bill's, an
 * invoice's, a payment's, a rate contract's: every record the trail names that carries a number a person knows. The
 * activity log is the workflow service's, and the records are other services', which it may not read, so the
 * composition root names them and hands the naming to the log's route (`recordLabels` in `workflowRoutes`).
 *
 * Read in the request's own transaction, so a record the caller's tenant does not have is not named.
 */
const NUMBER_OF: Readonly<Record<string, string>> = {
  purchase_order: `SELECT id::text AS id, number AS label FROM procurement.purchase_orders WHERE id = ANY($1::uuid[])`,
  change_order: `SELECT id::text AS id, number AS label FROM projects.change_orders WHERE id = ANY($1::uuid[])`,
  vendor_bill: `SELECT id::text AS id, bill_number AS label FROM procurement.vendor_bills WHERE id = ANY($1::uuid[])`,
  client_invoice: `SELECT id::text AS id, number AS label FROM finance.client_invoices WHERE id = ANY($1::uuid[])`,
  vendor_payment: `SELECT id::text AS id, number AS label FROM finance.vendor_payments WHERE id = ANY($1::uuid[])`,
  rate_contract: `SELECT id::text AS id, number AS label FROM procurement.rate_contracts WHERE id = ANY($1::uuid[])`,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The numbers of the records named, keyed `<entityType>:<entityId>`; a record with no number, or none here, is left out. */
export async function recordLabels(
  tx: TenantTx,
  refs: ReadonlyArray<{ readonly entityType: string; readonly entityId: string }>,
): Promise<ReadonlyMap<string, string>> {
  const labels = new Map<string, string>();
  for (const [entityType, sql] of Object.entries(NUMBER_OF)) {
    const ids = [...new Set(refs.filter((r) => r.entityType === entityType && UUID.test(r.entityId)).map((r) => r.entityId.toLowerCase()))];
    if (ids.length === 0) continue;
    for (const row of await tx.query<{ id: string; label: string }>(sql, [ids])) labels.set(`${entityType}:${row.id}`, row.label);
  }
  return labels;
}
