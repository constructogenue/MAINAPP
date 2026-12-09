import { ShownRefusal } from '@cog/service-kit';
import { formatQuantity } from '@cog/money';
import type { TxLike } from './approval-subject.js';

/**
 * What a BOQ line has on order, and the cap on it (RPT-D-15, J-04).
 *
 * Raising an order from the BOQ ordered the line's full quantity every time, so two raises put 200% of it on order and
 * nothing said so. A line's ordered-to-date is the sum of the order lines that name it (`boq_item_id`), on every order not
 * cancelled: a draft counts, as it is what someone means to order, and a cancelled one does not, as it orders nothing. The
 * cap is that sum may not pass the line's own quantity: a raise from the BOQ orders only what is left, and an edit that
 * would take an order past it is refused, naming the line and what is already on order.
 *
 * The line's quantity is the projects service's, which this service may not read: the composition root hands it in
 * (`BoqQuantities`).
 */

export interface BoqQuantity {
  readonly quantityMicros: bigint;
  readonly uom: string;
  /** How a person knows the line: its section, item number and description. */
  readonly label: string;
}

/**
 * The BOQ lines' own quantities, from the projects service, through the composition root. It holds the lines it answers for
 * the caller's transaction, so the sum read after it counts every order raised before it (RPT-D-15).
 */
export interface BoqQuantities {
  quantitiesOf(tx: TxLike, boqItemIds: readonly string[]): Promise<ReadonlyMap<string, BoqQuantity>>;
}

/** An order would put more of a BOQ line on order than the BOQ holds. */
export class BoqOverOrdered extends ShownRefusal {
  override readonly name: string = 'BoqOverOrdered';
  constructor(message: string) {
    super('CONFLICT', message);
  }
}

/** "1,250.5 of 1,250.5 sqft already on order": the drawer's words and the refusal's. */
export function onOrderSentence(orderedMicros: bigint, quantityMicros: bigint, uom: string): string {
  return `${formatQuantity(orderedMicros.toString())} of ${formatQuantity(quantityMicros.toString())} ${uom} already on order`;
}

/** Each named BOQ line's quantity on orders not cancelled, other than `except` (the order being edited). */
export async function orderedOnBoqLines(tx: TxLike, boqItemIds: readonly string[], except: string | null): Promise<Map<string, bigint>> {
  if (boqItemIds.length === 0) return new Map();
  const rows = await tx.query<{ boq_item_id: string; ordered: string }>(
    `SELECT l.boq_item_id, SUM(l.quantity_micros)::text AS ordered
       FROM procurement.purchase_order_lines l
       JOIN procurement.purchase_orders o ON o.tenant_id = l.tenant_id AND o.id = l.purchase_order_id
      WHERE l.boq_item_id = ANY($1::uuid[]) AND o.state <> 'cancelled' AND ($2::uuid IS NULL OR o.id <> $2::uuid)
      GROUP BY l.boq_item_id`,
    [[...boqItemIds], except],
  );
  return new Map(rows.map((r) => [r.boq_item_id, BigInt(r.ordered)]));
}

/** Each named BOQ line's quantity on one order: what an edit of it already had on order. */
async function orderedOnOrder(tx: TxLike, boqItemIds: readonly string[], orderId: string): Promise<Map<string, bigint>> {
  const rows = await tx.query<{ boq_item_id: string; ordered: string }>(
    `SELECT boq_item_id, SUM(quantity_micros)::text AS ordered
       FROM procurement.purchase_order_lines
      WHERE purchase_order_id = $2 AND boq_item_id = ANY($1::uuid[])
      GROUP BY boq_item_id`,
    [[...boqItemIds], orderId],
  );
  return new Map(rows.map((r) => [r.boq_item_id, BigInt(r.ordered)]));
}

/** What is left of a line to order: its quantity less what is on order, never below nothing. */
export function remainderOf(quantityMicros: bigint, orderedMicros: bigint): bigint {
  return quantityMicros > orderedMicros ? quantityMicros - orderedMicros : 0n;
}

/**
 * The BOQ lines a raise orders, each at what is left of it (RPT-D-15): a line with nothing left is refused by name, and
 * nothing is raised, rather than ordered twice over or quietly dropped from the order. `quantityMicros` comes back as the
 * remainder; the rest of each line as it was given.
 */
export async function whatIsLeftToOrder<L extends { readonly id: string; readonly description: string; readonly uom: string; readonly quantityMicros: bigint }>(
  tx: TxLike,
  lines: readonly L[],
): Promise<L[]> {
  const ordered = await orderedOnBoqLines(tx, lines.map((l) => l.id), null);
  const exhausted = lines.filter((l) => remainderOf(l.quantityMicros, ordered.get(l.id) ?? 0n) === 0n);
  if (exhausted.length > 0) {
    throw new BoqOverOrdered(
      `${exhausted.map((l) => `${l.description}: ${onOrderSentence(ordered.get(l.id) ?? 0n, l.quantityMicros, l.uom)}`).join('; ')}. Nothing is left to order on ${exhausted.length === 1 ? 'it' : 'them'}.`,
    );
  }
  return lines.map((l) => ({ ...l, quantityMicros: remainderOf(l.quantityMicros, ordered.get(l.id) ?? 0n) }));
}

/**
 * Refuse an order whose BOQ-linked lines would take a BOQ line past its quantity, counting every other order on it.
 * A line whose BOQ line is no longer there has nothing to cap it. An edit (`except`, the order edited) that orders no more
 * of a line than the order already did is not refused, though the line is now over (its quantity revised down since): it
 * takes nothing more from the line, and a rate or a description corrected on the order is not an over-order.
 */
export async function refuseBeyondBoq(
  tx: TxLike,
  lines: ReadonlyArray<{ readonly boqItemId?: string | undefined; readonly quantity: bigint }>,
  boq: BoqQuantities,
  except: string | null,
): Promise<void> {
  const mine = new Map<string, bigint>();
  for (const line of lines) {
    if (line.boqItemId === undefined) continue;
    mine.set(line.boqItemId, (mine.get(line.boqItemId) ?? 0n) + line.quantity);
  }
  if (mine.size === 0) return;
  const ids = [...mine.keys()];
  // the lines first, held (`quantitiesOf`), then the sums: in that order, a raise or edit of the same line at once is
  // measured after this one, never beside it
  const limits = await boq.quantitiesOf(tx, ids);
  const elsewhere = await orderedOnBoqLines(tx, ids, except);
  const before = except === null ? new Map<string, bigint>() : await orderedOnOrder(tx, ids, except);
  const over: string[] = [];
  for (const [id, quantity] of mine) {
    const limit = limits.get(id);
    if (limit === undefined) continue;
    const other = elsewhere.get(id) ?? 0n;
    if (other + quantity > limit.quantityMicros && quantity > (before.get(id) ?? 0n)) {
      over.push(
        `${limit.label}: ${onOrderSentence(other, limit.quantityMicros, limit.uom)} on other orders, so this one can take at most ${formatQuantity(remainderOf(limit.quantityMicros, other).toString())} ${limit.uom}`,
      );
    }
  }
  if (over.length > 0) throw new BoqOverOrdered(`${over.join('; ')}.`);
}
