'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { API_ROUTES, NOT_SENT, ORDER_CHANGED_SINCE_READ, type ApiError, type DecisionKind } from '@cog/contracts';
import { apiAsCaller } from '../../../lib/api';
import { identifiesNobody, load, optionalText, reasonSentence, refused as answerOf, spelled, text, type RefusalTarget } from '@cog/design-system';
import { onSite } from '../../../lib/on-site';

export interface DecisionState {
  readonly message: string | null;
  readonly refusal: ApiError | null;
  readonly unreachable: boolean;
  /** Where the answer sends the person: an ended session signs in again, in a new tab, the note kept (N-12). */
  readonly link?: RefusalTarget;
}

/** A decision refused because the request identified nobody: said as every form says it, with its way to sign in again. */
function signedOut(error: ApiError): DecisionState | null {
  if (!identifiesNobody({ kind: 'refused', error })) return null;
  const answer = answerOf({ kind: 'refused', error });
  return { message: answer.error, refusal: null, unreachable: false, ...(answer.link === undefined ? {} : { link: answer.link }) };
}

function refused(error: ApiError, orderId: string): DecisionState {
  const nobody = signedOut(error);
  if (nobody !== null) return nobody;
  // the one thing a decision's body can get wrong before it is sent is its note (T-SHELL-136)
  if (error.requestId === NOT_SENT) return { message: spelled('A note', error.message), refusal: null, unreachable: false };
  // The order moved under this screen and still waits: draw it as it is now, so the sentence beside it is about what they
  // can read (RPT-D-3). An order no longer waiting stays drawn: redrawn, it would leave the queue with nothing said.
  if (error.message === ORDER_CHANGED_SINCE_READ) {
    revalidatePath('/approvals');
    revalidatePath(`/purchase-orders/${orderId}`);
    revalidatePath('/projects/[projectId]/orders/[id]', 'page');
  }
  // The engine's reason travels as the message; the screen gets the sentence.
  // The server words it "approval refused: <reason>"; the design has a sentence for the bare reason (CF-RG-54).
  const sentence = reasonSentence(error.message.replace(/^approval refused: /, ''));
  return { message: null, unreachable: false, refusal: sentence === undefined ? error : { ...error, message: sentence } };
}

/**
 * One decision, then on to `after` — the next order in the queue from the
 * approvals pane, the order itself from its own page.
 *
 * Approve or Decline is the submit button that was pressed. The server holds
 * every rule — who may decide, never your own, a decline needs a reason — and
 * a refusal comes back as its own sentence on the pane.
 */
export async function decideOrder(
  orderId: string,
  expectedVersion: number,
  after: string,
  _previous: DecisionState,
  form: FormData,
): Promise<DecisionState> {
  const decision = text(form, 'decision');
  const remarks = optionalText(form, 'remarks');
  const client = await apiAsCaller();

  if (decision === 'decline') {
    if (remarks === undefined) {
      return { message: 'Say why it is declined — the person who raised it reads this.', refusal: null, unreachable: false };
    }
    const result = await load(client, API_ROUTES.declinePurchaseOrder, { params: { id: orderId }, body: { remarks, expectedVersion } });
    if (result.kind === 'unreachable') return { message: null, refusal: null, unreachable: true };
    if (result.kind === 'refused') return refused(result.error, orderId);
  } else if (decision === 'approve') {
    const result = await load(client, API_ROUTES.approvePurchaseOrder, {
      params: { id: orderId },
      body: remarks === undefined ? { expectedVersion } : { remarks, expectedVersion },
    });
    if (result.kind === 'unreachable') return { message: null, refusal: null, unreachable: true };
    if (result.kind === 'refused') return refused(result.error, orderId);
  } else {
    return { message: 'Choose Approve or Decline.', refusal: null, unreachable: false };
  }

  revalidatePath('/approvals');
  revalidatePath('/purchase-orders');
  revalidatePath('/');
  revalidatePath(`/purchase-orders/${orderId}`);
  revalidatePath('/projects/[projectId]/orders/[id]', 'page');
  redirect(onSite(after, '/approvals'));
}

/**
 * One decision on something besides an order (J-12), then on to `after`. The server holds every rule, as for an order; a page left
 * open on something since decided is redrawn, so the sentence beside it is about what the person can see.
 */
export async function decideWaiting(
  kind: DecisionKind,
  id: string,
  expectedVersion: number,
  after: string,
  _previous: DecisionState,
  form: FormData,
): Promise<DecisionState> {
  const decision = text(form, 'decision');
  const remarks = optionalText(form, 'remarks');
  const client = await apiAsCaller();
  const params = { entityType: kind, entityId: id };

  if (decision === 'decline') {
    if (remarks === undefined) {
      return { message: 'Say why it is declined — the person who raised it reads this.', refusal: null, unreachable: false };
    }
    const result = await load(client, API_ROUTES.declineDecision, { params, body: { remarks, expectedVersion } });
    if (result.kind === 'unreachable') return { message: null, refusal: null, unreachable: true };
    if (result.kind === 'refused') return refusedWaiting(result.error);
  } else if (decision === 'approve') {
    const result = await load(client, API_ROUTES.approveDecision, {
      params,
      body: remarks === undefined ? { expectedVersion } : { remarks, expectedVersion },
    });
    if (result.kind === 'unreachable') return { message: null, refusal: null, unreachable: true };
    if (result.kind === 'refused') return refusedWaiting(result.error);
  } else {
    return { message: 'Choose Approve or Decline.', refusal: null, unreachable: false };
  }

  revalidatePath('/approvals');
  revalidatePath('/');
  redirect(onSite(after, '/approvals'));
}

function refusedWaiting(error: ApiError): DecisionState {
  const nobody = signedOut(error);
  if (nobody !== null) return nobody;
  if (error.requestId === NOT_SENT) return { message: spelled('A note', error.message), refusal: null, unreachable: false };
  if (error.code === 'CONFLICT' || error.code === 'NOT_FOUND') revalidatePath('/approvals');
  const sentence = reasonSentence(error.message.replace(/^approval refused: /, ''));
  return { message: null, refusal: sentence === undefined ? error : { ...error, message: sentence }, unreachable: false };
}
