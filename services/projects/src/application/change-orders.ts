import { randomUUID } from 'node:crypto';
import type { Paise, TenantContext } from '@cog/contracts';
import { fromWire } from '@cog/money';
import {
  type ChangeOrder,
  type ChangeOrderState,
  type ClientDecision,
  ChangeOrderError,
  contractValue,
  decide,
  releaseToClient,
  revise,
  withdraw,
  submitForReview,
} from '../domain/change-order.js';
import type { TxLike } from './boq-writes.js';
import { assertFinishesVariations, assertProjectOpen, assertTakesDecisions, ProjectDecisionsClosed, projectStateOf, takesDecisions } from './project-guard.js';
import { ShownRefusal, todayInIndia } from '@cog/service-kit';

/**
 * Change orders — persistence for `domain/change-order.ts`.
 *
 * **Every rule already lives in the domain**, which was written before this
 * table existed and records CO-01, CO-02 and CO-03. Nothing here decides
 * anything: `decide()` refuses an illegal transition, `submitForReview()` refuses
 * a zero-value variation, and `contractValue()` derives the current value from
 * the original plus the approved rows. This file loads, calls and stores.
 *
 * That division is the reason **CO-04 cannot happen here**. Approving the same
 * variation twice adds its cost twice in the legacy (`change-orders.js:62-94`
 * never checks the current status before incrementing). The domain's transition
 * table has `client_approved: []` — an approved variation has nowhere to go —
 * so the second call is refused before any write is attempted. The `WHERE state
 * = $n` on the UPDATE is what makes that hold under concurrency too.
 */

const FK_VIOLATION = '23503';
const UNIQUE_VIOLATION = '23505';

export class ChangeOrderNotFound extends Error {
  override readonly name = 'ChangeOrderNotFound';
}

export class ChangeOrderConflict extends Error {
  override readonly name = 'ChangeOrderConflict';
}

export interface StoredChangeOrder extends ChangeOrder {
  readonly number: string;
  readonly description: string;
  /** When it went to the client; `null` while a draft, and for a variation decided before 0101 recorded the moment. */
  readonly submittedAt: Date | null;
  /**
   * The signatory named on the decision, as typed. `decidedBy` is who RECORDED it (a principal id) since 0122; a
   * variation decided before then carries the typed name in both (RPT-C-28).
   */
  readonly signedBy: string | null;
  /** Why the firm's own review sent it back. */
  readonly reviewNote: string | null;
  readonly version: number;
}

type Row = {
  id: string;
  project_id: string;
  number: string;
  title: string;
  description: string;
  cost_impact: string;
  state: string;
  submitted_at: string | null;
  decided_by: string | null;
  signed_by: string | null;
  decided_at: string | null;
  review_note: string | null;
  version: number;
};

const COLUMNS = `id, project_id, number, title, description,
                 cost_impact::text AS cost_impact, state,
                 submitted_at::text AS submitted_at, decided_by, signed_by,
                 decided_at::text AS decided_at, review_note, version`;

function toStored(r: Row): StoredChangeOrder {
  return {
    id: r.id,
    projectId: r.project_id,
    number: r.number,
    title: r.title,
    description: r.description,
    state: r.state as ChangeOrderState,
    costImpact: fromWire(r.cost_impact),
    submittedAt: r.submitted_at === null ? null : new Date(r.submitted_at),
    decidedBy: r.decided_by,
    signedBy: r.signed_by,
    decidedAt: r.decided_at === null ? null : new Date(r.decided_at),
    reviewNote: r.review_note,
    version: r.version,
  };
}

/**
 * A variation's number in the order a person counts: VO-1, VO-2, VO-10, not VO-10 before VO-2 as text sorts it (CF-RG-27).
 * The prefix, then its trailing digits as a number, then the whole number to settle the rest.
 */
export function naturalOrder(column: string): string {
  return `regexp_replace(${column}, '[0-9]+$', ''), (substring(${column} from '([0-9]+)$'))::numeric NULLS FIRST, ${column}`;
}

export async function listChangeOrders(
  tx: TxLike,
  projectId: string,
): Promise<StoredChangeOrder[]> {
  const rows = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM projects.change_orders WHERE project_id = $1 ORDER BY ${naturalOrder('number')}`,
    [projectId],
  );
  return rows.map(toStored);
}

export async function getChangeOrder(tx: TxLike, id: string): Promise<StoredChangeOrder> {
  const rows = await tx.query<Row>(`SELECT ${COLUMNS} FROM projects.change_orders WHERE id = $1`, [
    id,
  ]);
  const row = rows[0];
  if (row === undefined) throw new ChangeOrderNotFound(`no such change order: ${id}`);
  return toStored(row);
}

/**
 * A change order reached through its project's URL. One that belongs to
 * another project is reported exactly as a missing one: a URL under project B
 * must not reach, or even reveal, project A's variation (CF-RG-29; the client
 * path is report row C-5).
 */
async function changeOrderOf(tx: TxLike, projectId: string, id: string): Promise<StoredChangeOrder> {
  const rows = await tx.query<Row>(
    `SELECT ${COLUMNS} FROM projects.change_orders WHERE id = $1 AND project_id = $2`,
    [id, projectId],
  );
  const row = rows[0];
  if (row === undefined) throw new ChangeOrderNotFound(`no such change order on this project: ${id}`);
  return toStored(row);
}

export interface CreateChangeOrderInputLike {
  readonly projectId: string;
  readonly number?: string | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  /** Signed paise: positive is an addition, negative an omission. */
  readonly costImpact: string;
}

export async function createChangeOrder(
  tx: TxLike,
  ctx: TenantContext,
  input: CreateChangeOrderInputLike,
  allocateNumber?: () => Promise<string>,
): Promise<StoredChangeOrder> {
  await assertProjectOpen(tx, input.projectId);
  const id = randomUUID();
  const number = input.number?.trim() || (allocateNumber ? await allocateNumber() : `SO-${id.slice(0, 6).toUpperCase()}`);
  try {
    await tx.query(
      `INSERT INTO projects.change_orders
         (tenant_id, id, project_id, number, title, description, cost_impact, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        ctx.tenantId,
        id,
        input.projectId,
        number,
        input.title,
        input.description ?? '',
        fromWire(input.costImpact),
        ctx.principal.id,
      ],
    );
  } catch (error) {
    throw asWriteError(error, number);
  }
  return getChangeOrder(tx, id);
}

/**
 * Send a draft variation for the firm's own review, a new pass of the chain (`review_round`). `submitForReview` refuses a zero one.
 * The client sees nothing yet: `releaseChangeOrderToClient` is what puts it with them.
 */
export async function submitChangeOrder(
  tx: TxLike,
  ctx: TenantContext,
  projectId: string,
  id: string,
  expectedVersion: number,
): Promise<StoredChangeOrder> {
  const current = await changeOrderOf(tx, projectId, id);
  assertVersion(current, expectedVersion);
  await assertProjectOpen(tx, current.projectId);

  // The domain decides whether this is legal. If it is not, nothing is written.
  const next = submitForReview(current);

  const rows = await tx.query<Row>(
    `UPDATE projects.change_orders
        SET state = $2, review_round = review_round + 1, review_sent_at = now(), review_note = NULL, sent_by = $5, version = version + 1, updated_at = now()
      WHERE id = $1 AND version = $3 AND state = $4
    RETURNING ${COLUMNS}`,
    [id, next.state, expectedVersion, current.state, ctx.principal.id],
  );
  return oneOr(rows);
}

export interface EditChangeOrderInputLike {
  readonly number: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly costImpact: string;
  readonly expectedVersion: number;
}

/** Change a draft: what the review or the client said no to is corrected here and sent again. Only a draft: the rest has been read. */
export async function editChangeOrder(tx: TxLike, ctx: TenantContext, projectId: string, id: string, input: EditChangeOrderInputLike): Promise<StoredChangeOrder> {
  const current = await changeOrderOf(tx, projectId, id);
  assertVersion(current, input.expectedVersion);
  await assertProjectOpen(tx, current.projectId);
  if (current.state !== 'draft') throw new ChangeOrderError(`a change order in ${current.state} cannot be edited`);
  try {
    const rows = await tx.query<Row>(
      `UPDATE projects.change_orders
          SET number = $2, title = $3, description = $4, cost_impact = $5, edited_by = $7, version = version + 1, updated_at = now()
        WHERE id = $1 AND version = $6 AND state = 'draft'
      RETURNING ${COLUMNS}`,
      [id, input.number, input.title, input.description ?? current.description, fromWire(input.costImpact), input.expectedVersion, ctx.principal.id],
    );
    return oneOr(rows);
  } catch (error) {
    throw asWriteError(error, input.number);
  }
}

/**
 * Withdraw it. It stays on the record, and leaves whatever it was waiting for (CF-PRJ-17). A client's no stays on it. A handed-over
 * project can still finish what it has, so one left waiting there, which can no longer be decided (CF-PRJ-09-VO), is not stranded.
 */
export async function withdrawChangeOrder(tx: TxLike, projectId: string, id: string, expectedVersion: number): Promise<StoredChangeOrder> {
  const current = await changeOrderOf(tx, projectId, id);
  assertVersion(current, expectedVersion);
  await assertFinishesVariations(tx, projectId);
  const next = withdraw(current);
  const rows = await tx.query<Row>(
    `UPDATE projects.change_orders
        SET state = $2, version = version + 1, updated_at = now()
      WHERE id = $1 AND version = $3 AND state = $4
    RETURNING ${COLUMNS}`,
    [id, next.state, expectedVersion, current.state],
  );
  return oneOr(rows);
}

/** A client's no, back to a draft: it goes through the review and to the client again, a new pass (CF-PRJ-17). */
export async function reviseChangeOrder(tx: TxLike, projectId: string, id: string, expectedVersion: number): Promise<StoredChangeOrder> {
  const current = await changeOrderOf(tx, projectId, id);
  assertVersion(current, expectedVersion);
  await assertProjectOpen(tx, current.projectId);
  const next = revise(current);
  // what they said goes on the card: the decision's own columns are for the one standing, and it stands no longer. The day is
  // India's, as every day here is (CF-RG-33): the UTC day was the day before from 00:00 to 05:30 IST
  const said = `The client declined this${current.signedBy === null ? '' : `, signed by ${current.signedBy}`}${current.decidedAt === null ? '' : `, on ${todayInIndia(current.decidedAt)}`}.`;
  const rows = await tx.query<Row>(
    `UPDATE projects.change_orders
        SET state = $2, decided_by = NULL, signed_by = NULL, decided_at = NULL, review_note = $5, version = version + 1, updated_at = now()
      WHERE id = $1 AND version = $3 AND state = $4
    RETURNING ${COLUMNS}`,
    [id, next.state, expectedVersion, current.state, said],
  );
  return oneOr(rows);
}

/** A variation waiting on the firm's own review, as the chain's subject. */
export interface VariationInReview {
  readonly id: string;
  readonly projectId: string;
  readonly projectCode: string;
  readonly number: string;
  readonly title: string;
  readonly costImpact: string;
  readonly createdBy: string;
  /** Whoever sent it and whoever last changed it: they do not approve it either. */
  readonly writers: readonly string[];
  readonly round: number;
  readonly version: number;
  readonly sentAt: string;
}

const REVIEW_COLUMNS = `co.id, co.project_id, p.code AS project_code, co.number, co.title, co.cost_impact::text AS cost_impact,
         co.created_by, co.sent_by, co.edited_by, co.review_round, co.version, co.review_sent_at::text AS sent_at`;

type ReviewRow = {
  id: string;
  project_id: string;
  project_code: string;
  number: string;
  title: string;
  cost_impact: string;
  created_by: string;
  sent_by: string | null;
  edited_by: string | null;
  review_round: number;
  version: number;
  sent_at: string;
};

const toReview = (r: ReviewRow): VariationInReview => ({
  id: r.id,
  projectId: r.project_id,
  projectCode: r.project_code,
  number: r.number,
  title: r.title,
  costImpact: r.cost_impact,
  createdBy: r.created_by,
  writers: [r.sent_by, r.edited_by].filter((who): who is string => who !== null),
  round: r.review_round,
  version: r.version,
  sentAt: r.sent_at,
});

/** The variations waiting on the review, within the caller's projects (`null` reaches every project). */
export async function variationsInReview(tx: TxLike, scope: readonly string[] | null): Promise<VariationInReview[]> {
  const rows = await tx.query<ReviewRow>(
    `SELECT ${REVIEW_COLUMNS}
       FROM projects.change_orders co
       JOIN projects.projects p ON p.tenant_id = co.tenant_id AND p.id = co.project_id
      WHERE co.state = 'pending_review' AND p.state NOT IN ('closed', 'lost')
        AND ($1::uuid[] IS NULL OR co.project_id = ANY($1::uuid[]))
      ORDER BY co.review_sent_at, ${naturalOrder('co.number')}`,
    [scope === null ? null : [...scope]],
  );
  return rows.map(toReview);
}

export async function variationInReview(tx: TxLike, id: string): Promise<VariationInReview | null> {
  const rows = await tx.query<ReviewRow>(
    `SELECT ${REVIEW_COLUMNS}
       FROM projects.change_orders co
       JOIN projects.projects p ON p.tenant_id = co.tenant_id AND p.id = co.project_id
      WHERE co.id = $1 AND co.state = 'pending_review'`,
    [id],
  );
  const row = rows[0];
  return row === undefined ? null : toReview(row);
}

/**
 * Whether a variation's review can still be approved on its way to the client (CF-PRJ-09-VO): only where the client can
 * still decide it. Asked before ANY stage of the review records an approval, since every one of them leads to the client,
 * and again at the last. What was with the review at handover is finished by sending it back or withdrawing it (the
 * banner's closing out): approved on, it would wait on the client's list for a decision nobody can record there. Closed or
 * lost, nothing on it is finished at all.
 */
export async function assertReviewReachesClient(tx: TxLike, projectId: string): Promise<void> {
  const { state } = await projectStateOf(tx, projectId);
  if (state === 'handed_over') {
    throw new ShownRefusal(
      'CONFLICT',
      'This project has been handed over, so the client can no longer decide a variation on it: send this one back, or withdraw it.',
    );
  }
  if (!takesDecisions(state)) throw new ProjectDecisionsClosed(state);
}

/** The review's last approval: with the client from now, and dated, as the portal and the waiting-for-signature list read it. */
export async function releaseChangeOrderToClient(tx: TxLike, id: string): Promise<StoredChangeOrder> {
  const current = await getChangeOrder(tx, id);
  await assertReviewReachesClient(tx, current.projectId);
  const next = releaseToClient(current);
  const rows = await tx.query<Row>(
    `UPDATE projects.change_orders
        SET state = $2, submitted_at = now(), version = version + 1, updated_at = now()
      WHERE id = $1 AND state = $3
    RETURNING ${COLUMNS}`,
    [id, next.state, current.state],
  );
  return oneOr(rows);
}

/** The review said no: back to a draft the person who raised it can change and send again, with why on its card. */
export async function sendChangeOrderBack(tx: TxLike, id: string, note: string): Promise<StoredChangeOrder> {
  await assertFinishesVariations(tx, (await getChangeOrder(tx, id)).projectId);
  const rows = await tx.query<Row>(
    `UPDATE projects.change_orders
        SET state = 'draft', review_note = $2, version = version + 1, updated_at = now()
      WHERE id = $1 AND state = 'pending_review'
    RETURNING ${COLUMNS}`,
    [id, note],
  );
  return oneOr(rows);
}

/**
 * Record the client's decision.
 *
 * `decide()` refuses anything but an explicit approve or reject, refuses an
 * empty signatory, and refuses a transition the state machine does not allow —
 * which is what stops an approved variation being approved again (CO-04).
 *
 * `approveChangeOrderAsClient` (`change-orders.js:96-118`) instead treats
 * everything that is not the literal string `Reject` as approval, including a
 * missing field (CO-03).
 */
export async function decideChangeOrder(
  tx: TxLike,
  projectId: string,
  id: string,
  decision: ClientDecision,
  signedBy: string,
  expectedVersion: number,
  /** The principal recording it: a staff member holding `record_client_decision`, or the client in the portal. */
  recordedBy: string,
): Promise<StoredChangeOrder> {
  // a project handed over, closed or lost takes no more decisions (CF-RG-75, CF-PRJ-09-VO)
  await assertTakesDecisions(tx, projectId);
  const current = await changeOrderOf(tx, projectId, id);
  assertVersion(current, expectedVersion);

  const at = new Date();
  const next = decide(current, decision, signedBy, at);

  // `decided_by` names who recorded it and `signed_by` the signatory (0122, RPT-C-28): a typed name alone let anyone
  // manufacture a client's approval with nobody to answer for it
  const rows = await tx.query<Row>(
    `UPDATE projects.change_orders
        SET state = $2, decided_by = $3, signed_by = $8, decided_at = $4,
            version = version + 1, updated_at = now()
      WHERE id = $1 AND version = $5 AND state = $6 AND project_id = $7
    RETURNING ${COLUMNS}`,
    [id, next.state, recordedBy, at.toISOString(), expectedVersion, current.state, projectId, signedBy],
  );
  return oneOr(rows);
}

/**
 * A client's own decision, from the portal. A draft is not shown to a client (`clientVariations`), so to them it is not
 * there, and deciding one must not say otherwise.
 */
export async function decideChangeOrderAsClient(
  tx: TxLike,
  projectId: string,
  id: string,
  decision: ClientDecision,
  signedBy: string,
  expectedVersion: number,
  recordedBy: string,
): Promise<StoredChangeOrder> {
  const current = await changeOrderOf(tx, projectId, id);
  // what the client has not been sent, they cannot decide: the firm's review is as unseen as a draft, and so is one withdrawn from
  // either (J-12). It is the filter `client-view.ts` lists by
  if (current.state === 'draft' || current.state === 'pending_review' || (current.state === 'withdrawn' && current.submittedAt === null)) {
    throw new ChangeOrderNotFound(`no such change order on this project: ${id}`);
  }
  return decideChangeOrder(tx, projectId, id, decision, signedBy, expectedVersion, recordedBy);
}

export interface DerivedContract {
  readonly original: Paise | null;
  readonly current: Paise | null;
  readonly approvedVariations: number;
  readonly pendingVariations: number;
}

/**
 * The contract value for a project.
 *
 * `contractValue()` in the domain does the arithmetic; this supplies the rows.
 * `original` may be `null` — a project with no entered contract value has no
 * derived one either, and returning zero would be PROJ-01's mistake in a new
 * place.
 */
export async function derivedContractValue(
  tx: TxLike,
  projectId: string,
  original: Paise | null,
): Promise<DerivedContract> {
  const orders = await listChangeOrders(tx, projectId);
  const pending = orders.filter((co) => co.state === 'pending_client').length;

  if (original === null) {
    return {
      original: null,
      current: null,
      approvedVariations: orders.filter((co) => co.state === 'client_approved').length,
      pendingVariations: pending,
    };
  }

  const value = contractValue(original, orders);
  return {
    original: value.original,
    current: value.current,
    approvedVariations: value.approvedVariations,
    pendingVariations: pending,
  };
}

function assertVersion(current: StoredChangeOrder, expectedVersion: number): void {
  if (current.version !== expectedVersion) {
    throw new ChangeOrderConflict(
      `this change order was modified by someone else (expected version ${expectedVersion}, found ${current.version})`,
    );
  }
}

function oneOr(rows: Row[]): StoredChangeOrder {
  const row = rows[0];
  if (row === undefined) {
    throw new ChangeOrderConflict(
      'this change order was changed by someone else while the change was being saved',
    );
  }
  return toStored(row);
}

function asWriteError(error: unknown, number: string): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === UNIQUE_VIOLATION) {
    // said whole, on the number field, with nothing after it (D-16, CF-PRJ-18)
    const sentence = `this project already has a change order numbered ${number}`;
    return new ShownRefusal('CONFLICT', sentence, [{ path: 'number', reason: sentence }]);
  }
  if (code === FK_VIOLATION) {
    return new ChangeOrderNotFound('that project does not exist in this organisation');
  }
  return error;
}

export { ChangeOrderError };
