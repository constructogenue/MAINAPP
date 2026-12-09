import type { TxLike } from './boq-writes.js';
import { itemOrderSql } from './boq-writes.js';

/**
 * Reading BOQ lines so a purchase order can be raised against them.
 *
 * **This lives in `projects` because the rule below is projects' rule**, not the
 * composition root's: what makes a BOQ line orderable, and at what rate. The
 * endpoint that creates the order is in `services/host`, because it needs both
 * this and `procurement` and no service may import another — but host only
 * wires the two together. There is no conditional about BOQ semantics there.
 */

export class BoqLineNotOrderable extends Error {
  override readonly name = 'BoqLineNotOrderable';
}

export interface OrderableBoqLine {
  readonly id: string;
  /** Its section: what a trade package is named by, for the contract the order line is measured against (RPT-D-24). */
  readonly section: string;
  readonly description: string;
  readonly uom: string;
  readonly quantityMicros: bigint;
  /** What it costs us, per unit, in paise. Never the client-facing rate. */
  readonly costRate: bigint;
}

/**
 * Load BOQ lines that a purchase order may be raised against.
 *
 * **A line with no cost rate is refused, not defaulted.** `boq.js:233` reads
 * `Number(item.cost_rate || item.rate || 0)` — falling back to the *client-facing*
 * rate when the cost is unknown, and then to zero. So the legacy raises purchase
 * orders at the selling price, or at nothing, and neither is visible to whoever
 * approves it.
 *
 * `cost_rate` is NULL for UNKNOWN here on purpose (BOQ-02): a BOQ line whose
 * cost nobody has established has no defensible purchase-order rate, and
 * inventing one is what `BoqView.js:137`'s 78% and `boq.js:110`'s 80% both do.
 * Refusing is the only answer that does not put a fabricated number in front of
 * an approver. Recorded as **BOQ-06**.
 */
export async function loadOrderableBoqLines(
  tx: TxLike,
  projectId: string,
  itemIds: readonly string[],
): Promise<OrderableBoqLine[]> {
  if (itemIds.length === 0) throw new BoqLineNotOrderable('no BOQ lines were named');

  // held for the raise, in id order, so a second raise of a line waits for the first and then sees what it ordered (RPT-D-15)
  await lockBoqLines(tx, itemIds);
  const rows = await tx.query<{
    id: string;
    section: string;
    description: string;
    uom: string;
    quantity_micros: string;
    cost_rate: string | null;
    awaiting_approval: boolean;
  }>(
    `SELECT id, section, description, uom, quantity_micros::text, cost_rate::text, awaiting_approval
       FROM projects.boq_items
      WHERE project_id = $1 AND id = ANY($2::uuid[])
      ORDER BY section, ${itemOrderSql('item_no')}`,
    [projectId, [...itemIds]],
  );

  // RLS has already removed another tenant's lines, so a short result is
  // indistinguishable from a bad id — and must stay that way.
  if (rows.length !== itemIds.length) {
    throw new BoqLineNotOrderable('some of those BOQ lines do not exist in this project');
  }

  const withoutCost = rows.filter((r) => r.cost_rate === null);
  if (withoutCost.length > 0) {
    throw new BoqLineNotOrderable(
      `these BOQ lines have no cost rate, so no purchase order rate can be derived: ${withoutCost
        .map((r) => r.description)
        .join(', ')}`,
    );
  }

  // J-12: a line is ordered against once it has been through "BOQ approval", and again after any change to it.
  const waiting = rows.filter((r) => r.awaiting_approval);
  if (waiting.length > 0) {
    throw new BoqLineNotOrderable(
      `these BOQ lines are waiting for approval, so nothing can be ordered against them yet: ${waiting
        .map((r) => r.description)
        .join(', ')}`,
    );
  }

  return rows.map((r) => ({
    id: r.id,
    section: r.section,
    description: r.description,
    uom: r.uom,
    quantityMicros: BigInt(r.quantity_micros),
    costRate: BigInt(r.cost_rate as string),
  }));
}

/**
 * Hold the named BOQ lines for an order being raised or edited against them (RPT-D-15). The cap sums what is on order and
 * compares it with the line: two raises of one line at once, each reading before the other wrote, would both pass under
 * READ COMMITTED and put the line on order twice. Locked here, the second waits until the first commits, and its sum then
 * reads what the first ordered. Always in id order, so two orders touching the same lines cannot deadlock on them.
 */
async function lockBoqLines(tx: TxLike, ids: readonly string[]): Promise<void> {
  await tx.query(`SELECT id FROM projects.boq_items WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [[...ids]]);
}

/**
 * The named BOQ lines' quantities, for procurement's cap on what is ordered against them (RPT-D-15): handed to it by the
 * composition root, as procurement may not read this service's tables, and read only by an order's write: the lines are
 * held for it (`lockBoqLines`) before procurement sums what is on order. A line not there (deleted, or another tenant's) is
 * simply absent.
 */
export async function boqLineQuantities(
  tx: TxLike,
  ids: readonly string[],
): Promise<ReadonlyMap<string, { readonly quantityMicros: bigint; readonly uom: string; readonly label: string }>> {
  if (ids.length === 0) return new Map();
  await lockBoqLines(tx, ids);
  const rows = await tx.query<{ id: string; quantity_micros: string; uom: string; section: string; item_no: string; description: string }>(
    `SELECT id, quantity_micros::text AS quantity_micros, uom, section, item_no, description
       FROM projects.boq_items WHERE id = ANY($1::uuid[])`,
    [[...ids]],
  );
  return new Map(rows.map((r) => [r.id, { quantityMicros: BigInt(r.quantity_micros), uom: r.uom, label: `${r.section} ${r.item_no} · ${r.description}` }]));
}
