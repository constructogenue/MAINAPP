import { ORDER_CHANGED_SINCE_READ } from '@cog/contracts';
import type { PoState } from '../domain/purchase-order.js';

/**
 * What `services/host` needs in order to submit a purchase order to the
 * approval engine — and what it does with the engine's answer.
 *
 * Both halves live **here**, in the service that owns the aggregate, not in the
 * composition root. Host may orchestrate: call workflow for the decision, call
 * this to apply it. It must not contain a rule about what an approval means,
 * because the moment it does, domain logic has moved into the composition layer
 * and the one-way dependency rule is decorative.
 *
 * The rule below — *what a purchase order's state becomes once the chain
 * advances* — is procurement's, because procurement owns the state machine.
 * Workflow decides whether the approval is legitimate; procurement decides what
 * its own aggregate does about it.
 */

export interface TxLike {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<R[]>;
}

export const PURCHASE_ORDER_ENTITY_TYPE = 'purchase_order';

export interface ApprovalSubject {
  readonly entityId: string;
  /** The stage the chain is currently at for this order. */
  readonly currentStage: string;
  /** Who raised it. Compared against every approver, so self-approval is refused. */
  readonly requesterId: string;
  readonly state: PoState;
  /** Gross, in paise. The figure a value ceiling is compared against. */
  readonly amountPaise: bigint;
  /**
   * Which submission this is (`approval_round`). The approval history counts
   * this round's decisions only (RPT-D-4).
   */
  readonly round: number;
  /** What a decision on this order has to have read (RPT-D-3). */
  readonly version: number;
}

export class PurchaseOrderNotFound extends Error {
  override readonly name = 'PurchaseOrderNotFound';
}

/** A decision on an order waiting for one, that does not say which version it read. */
export class DecisionNamesNoVersion extends Error {
  override readonly name = 'DecisionNamesNoVersion';
  constructor() {
    super('A decision says which version of the order it read: expectedVersion is required.');
  }
}

/** A decision on a version of the order other than the one there now. */
export class PurchaseOrderChangedSinceRead extends Error {
  override readonly name = 'PurchaseOrderChangedSinceRead';
  constructor() {
    super(ORDER_CHANGED_SINCE_READ);
  }
}

/** A decision asked of an order that is not waiting for one. */
export class PurchaseOrderNotAwaitingDecision extends Error {
  override readonly name = 'PurchaseOrderNotAwaitingDecision';
  constructor() {
    super('This order is not waiting for a decision.');
  }
}

/**
 * Read the order's approval-relevant facts.
 *
 * `created_by` is the requester. It is read from the row rather than accepted
 * from the request: **APPR-02** records that the legacy's only creator
 * comparison is client-side and gates loading a summary rather than the approve
 * action, so a caller could approve their own request by calling the endpoint
 * directly.
 */
export async function loadApprovalSubject(tx: TxLike, id: string, lock = false): Promise<ApprovalSubject> {
  const rows = await tx.query<{
    id: string;
    state: string;
    approval_stage: string | null;
    created_by: string | null;
    gross: string;
    approval_round: number;
    version: number;
  }>(
    `SELECT id, state, approval_stage, created_by, gross, approval_round, version
       FROM procurement.purchase_orders
      WHERE id = $1${lock ? '\n      FOR UPDATE' : ''}`,
    [id],
  );
  const row = rows[0];
  // Another tenant's order is indistinguishable from a missing one, because RLS
  // has already made the row invisible and the response must not be more
  // specific than the policy.
  if (row === undefined) throw new PurchaseOrderNotFound(`no such purchase order: ${id}`);

  return {
    entityId: row.id,
    currentStage: row.approval_stage ?? '',
    requesterId: row.created_by ?? '',
    state: row.state as PoState,
    // What the approver is actually authorising. Compared against the stage's
    // value ceiling by the engine and used for nothing else — as a string from
    // pg, because a rupee-crore figure in paise has no business in a JS number.
    amountPaise: BigInt(row.gross),
    round: row.approval_round,
    version: row.version,
  };
}

/**
 * The order a decision is about to be made on, locked for that decision.
 *
 * **Only an order waiting for a decision can be approved or declined.** The
 * engine enters an empty stage at stage one, so without this a draft nobody had
 * submitted was approved straight through, and a declined order was approved
 * back to life (CF-PO-02).
 *
 * The row is read `FOR UPDATE`: a second decision on the same order waits here
 * until the first commits, then reads the state it left. So the check is made
 * against the order as it really is, and the engine records nothing for an
 * order that is no longer waiting. A guard at the write alone would be too
 * late: by then the engine has written its history row.
 *
 * **And only on the version the decider read (RPT-D-3).** Somebody's Approve is about the order on their screen: another
 * stage deciding, or anything else that moved it while they read, and they are told rather than deciding what they did not
 * see. The state is asked first, as the more useful sentence: an order no longer waiting will not be waiting when they look
 * again either.
 */
export async function loadSubjectAwaitingDecision(tx: TxLike, id: string, expectedVersion: number | undefined): Promise<ApprovalSubject> {
  const subject = await loadApprovalSubject(tx, id, true);
  if (subject.state !== 'pending_approval') throw new PurchaseOrderNotAwaitingDecision();
  if (expectedVersion === undefined) throw new DecisionNamesNoVersion();
  if (subject.version !== expectedVersion) throw new PurchaseOrderChangedSinceRead();
  return subject;
}

/**
 * Apply an advanced chain to the order.
 *
 * `complete` means the chain has no further stage. Only then does the order
 * become `approved`; otherwise it stays `pending_approval` and records which
 * stage it has reached.
 *
 * **This is the rule that must not live in host.** It is one line of policy —
 * "an order is approved when the chain completes, not when a stage passes" —
 * and it is exactly the kind of thing that ends up duplicated in a composition
 * layer and then diverges from the aggregate it describes.
 */
export async function applyChainAdvance(
  tx: TxLike,
  id: string,
  stage: string,
  complete: boolean,
): Promise<void> {
  // Only an order still waiting for a decision moves. The caller reads the
  // order through `loadSubjectAwaitingDecision`, locked, so this matches; the
  // predicate holds the rule at the write for any caller that did not
  // (CF-PO-02).
  const rows = await tx.query<{ id: string }>(
    `UPDATE procurement.purchase_orders
        SET approval_stage = $2,
            state          = CASE WHEN $3 THEN 'approved' ELSE 'pending_approval' END,
            version        = version + 1,
            updated_at     = now()
      WHERE id = $1 AND state = 'pending_approval'
      RETURNING id`,
    [id, stage, complete],
  );
  if (rows[0] === undefined) throw new PurchaseOrderNotAwaitingDecision();
}

/**
 * A declined order is cancelled — terminal, by design. A decline ends the
 * request; trying again is a new order, raised and approved from the start,
 * rather than the old one reopened with approvals from a round that said no.
 * Returns whether it moved: an order somebody else decided first does not.
 */
export async function cancelDeclinedOrder(tx: TxLike, id: string): Promise<boolean> {
  const rows = await tx.query<{ id: string }>(
    `UPDATE procurement.purchase_orders
        SET state = 'cancelled', version = version + 1, updated_at = now()
      WHERE id = $1 AND state = 'pending_approval'
      RETURNING id`,
    [id],
  );
  return rows.length > 0;
}

export class PurchaseOrderStaleWrite extends Error {
  override readonly name = 'PurchaseOrderStaleWrite';
}

/**
 * Send a draft order for approval.
 *
 * **This route did not exist, and its absence made the approval chain
 * unreachable.** `canTransition` has permitted `draft -> pending_approval`
 * since M1 and the engine has been complete for as long, but nothing over HTTP
 * could move an order into the state the engine acts on: a purchase order was
 * created as a draft and stayed one forever. Found by writing a demo seed that
 * tried to show an approval part-way through a chain.
 *
 * The state machine is consulted rather than bypassed — `WHERE state = 'draft'`
 * is `canTransition` expressed as a predicate, so a concurrent cancel or a
 * second submit loses rather than both winning.
 *
 * `expectedVersion` is required. Submitting an order somebody has edited under
 * you sends a different order for approval than the one that was read.
 */
export async function submitForApproval(
  tx: TxLike,
  id: string,
  expectedVersion: number,
): Promise<{ id: string; state: PoState; version: number }> {
  const rows = await tx.query<{ id: string; state: string; version: number }>(
    // Each submission is a new round, entered at its first stage. An order
    // edited back to draft after approval keeps its old stage and approvals in
    // the record, and none of them may decide the version submitted now
    // (RPT-D-4): the round is what tells them apart.
    `UPDATE procurement.purchase_orders
        SET state = 'pending_approval',
            approval_round = approval_round + 1,
            approval_stage = NULL,
            version = version + 1,
            updated_at = now()
      WHERE id = $1 AND version = $2 AND state = 'draft'
      RETURNING id, state, version`,
    [id, expectedVersion],
  );
  const row = rows[0];
  if (row !== undefined) {
    return { id: row.id, state: row.state as PoState, version: row.version };
  }

  // Which of the three reasons it failed for. A single "conflict" would leave
  // somebody guessing whether the order is gone, moved on, or edited.
  const current = await tx.query<{ state: string; version: number }>(
    `SELECT state, version FROM procurement.purchase_orders WHERE id = $1`,
    [id],
  );
  const found = current[0];
  if (found === undefined) throw new PurchaseOrderNotFound(`no such purchase order: ${id}`);
  if (found.state !== 'draft') {
    throw new PurchaseOrderStaleWrite(
      `this order is already ${found.state.replace(/_/g, ' ')}`,
    );
  }
  throw new PurchaseOrderStaleWrite(
    `this order was modified by someone else (expected version ${expectedVersion}, found ${found.version})`,
  );
}

/** Cancel a draft, pending_approval, or approved purchase order under its optimistic lock. */
export async function cancelPurchaseOrder(
  tx: TxLike,
  id: string,
  expectedVersion: number,
): Promise<{ id: string; state: PoState; version: number }> {
  const rows = await tx.query<{ id: string; state: string; version: number }>(
    `UPDATE procurement.purchase_orders
        SET state = 'cancelled',
            version = version + 1,
            updated_at = now()
      WHERE id = $1 AND version = $2 AND state IN ('draft', 'pending_approval', 'approved')
      RETURNING id, state, version`,
    [id, expectedVersion],
  );
  const row = rows[0];
  if (row !== undefined) {
    return { id: row.id, state: row.state as PoState, version: row.version };
  }

  const current = await tx.query<{ state: string; version: number }>(
    `SELECT state, version FROM procurement.purchase_orders WHERE id = $1`,
    [id],
  );
  const found = current[0];
  if (found === undefined) throw new PurchaseOrderNotFound(`no such purchase order: ${id}`);
  if (found.state === 'cancelled') {
    throw new PurchaseOrderStaleWrite('this order is already cancelled');
  }
  throw new PurchaseOrderStaleWrite(
    `this order was modified by someone else (expected version ${expectedVersion}, found ${found.version})`,
  );
}
