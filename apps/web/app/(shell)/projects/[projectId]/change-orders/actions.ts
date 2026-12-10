'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES, decideChangeOrderInput } from '@cog/contracts';
import { MoneyInputError, parseRupeesToWire, parseWholeNumber } from '@cog/money';
import { apiAsCaller } from '../../../../../lib/api';
import { idempotencyKeyFrom, load, refused, type Loaded } from '@cog/design-system';
import { failed, optionalText, succeeded, text, type ActionState } from '@cog/design-system';
import { redirect } from 'next/navigation';
import { rereadOnConflict } from '../../../../../lib/conflict';

/**
 * Variations.
 *
 * **`costImpact` is signed.** A credit is a negative number, entered as one.
 * The legacy has a `cost_impact` and a separate `vendor_po_impact`, both
 * displayed with a hardcoded `+` prefix (`ChangeOrdersView.js:240-241`), so a
 * variation that reduces the contract reads as one that increases it.
 *
 * **The decision is recorded once.** CO-04: approving a variation twice in the
 * legacy adds its cost twice, because approval is an update with no guard on
 * the state it is leaving. Here an already-decided variation has no legal
 * transition, so the second attempt is refused with a message rather than
 * silently doubling a contract value.
 */

export async function createChangeOrder(
  projectId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const number = optionalText(form, 'number');
  const title = text(form, 'title');
  if (title.length === 0) {
    return failed('A title is required.');
  }

  let costImpact: string;
  try {
    costImpact = parseRupeesToWire(text(form, 'costImpact'), 'Cost impact');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }

  const result = await load(await apiAsCaller(), API_ROUTES.createChangeOrder, {
    // the form's own key: a double submit replays the first answer (RPT-F-5)
    idempotencyKey: idempotencyKeyFrom(form),
    params: { projectId },
    body: {
      projectId,
      ...(number === undefined ? {} : { number }),
      title,
      costImpact,
      ...(optionalText(form, 'description') === undefined
        ? {}
        : { description: text(form, 'description') }),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/change-orders`);
  return succeeded(`${result.data.number} raised as a draft.`);
}

/**
 * A send or a decision refused as a CONFLICT (CF-PRJ-26). If the variation's version moved since the page read it, the
 * page was stale: the form gets the current version in place and keeps the refusal and what was typed, so a retry acts on
 * the variation as it is now. If the version did not move, the variation's state refused it: the page is read again, so it
 * shows that state. Any other refusal is said as it is.
 */
async function refusedForVariation(
  result: Exclude<Loaded<unknown>, { kind: 'ok' }>,
  projectId: string,
  changeOrderId: string,
  sent: number,
  reread: () => void,
): Promise<ActionState> {
  if (result.kind === 'refused' && result.error.code === 'CONFLICT') {
    const listed = await load(await apiAsCaller(), API_ROUTES.listChangeOrders, { params: { projectId } });
    const now = listed.kind === 'ok' ? listed.data.items.find((co) => co.id === changeOrderId)?.version : undefined;
    if (now !== undefined && now !== sent) return { ...refused(result), fresh: { expectedVersion: String(now) } };
    reread();
  }
  return refused(result);
}

export async function submitChangeOrder(
  projectId: string,
  changeOrderId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  let expectedVersion: number;
  try {
    expectedVersion = parseWholeNumber(text(form, 'expectedVersion'), 'Version');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }

  const result = await load(await apiAsCaller(), API_ROUTES.submitChangeOrder, {
    params: { projectId, changeOrderId },
    body: { expectedVersion },
  });
  if (result.kind !== 'ok') {
    return refusedForVariation(result, projectId, changeOrderId, expectedVersion, () =>
      revalidatePath(`/projects/${projectId}/change-orders`),
    );
  }

  revalidatePath(`/projects/${projectId}/change-orders`);
  revalidatePath('/approvals');
  return succeeded('Sent for review. It goes to the client once it is approved.');
}

export async function decideChangeOrder(
  projectId: string,
  changeOrderId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const decision = text(form, 'decision');
  const signedBy = text(form, 'signedBy');
  if (decision !== 'approve' && decision !== 'reject') return failed('Choose a decision.');
  if (signedBy.length === 0) return failed('Record who signed it.');

  let expectedVersion: number;
  try {
    expectedVersion = parseWholeNumber(text(form, 'expectedVersion'), 'Version');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }

  // the client's signed approval an approval is recorded against (RPT-C-28); the server refuses an approval without it.
  // Checked here, in these words: the contract parses the body before sending, and would refuse a malformed id by its field's name.
  const evidenceDocumentId = optionalText(form, 'evidenceDocumentId');
  if (evidenceDocumentId !== undefined && !decideChangeOrderInput.shape.evidenceDocumentId.safeParse(evidenceDocumentId).success) return failed('Choose the signed approval from the list.');
  const result = await load(await apiAsCaller(), API_ROUTES.decideChangeOrder, {
    params: { projectId, changeOrderId },
    body: { decision, signedBy, expectedVersion, ...(evidenceDocumentId === undefined ? {} : { evidenceDocumentId }) },
  });
  if (result.kind !== 'ok') {
    // the whole project's pages, as on a success: a decision recorded elsewhere moved the contract value they all show
    return refusedForVariation(result, projectId, changeOrderId, expectedVersion, () =>
      revalidatePath(`/projects/${projectId}`, 'layout'),
    );
  }

  // the contract value moved: every page under the project, the list and Today show it
  revalidatePath(`/projects/${projectId}`, 'layout');
  revalidatePath('/projects');
  revalidatePath('/');
  return succeeded(decision === 'approve' ? 'Approved by the client.' : 'Rejected.');
}

/** Change a draft: what the firm's review or the client said no to, corrected, to send again. */
export async function editChangeOrder(
  projectId: string,
  changeOrderId: string,
  expectedVersion: number,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const number = text(form, 'number');
  const title = text(form, 'title');
  if (number.length === 0 || title.length === 0) return failed('A number and a title are both required.');
  let costImpact: string;
  try {
    costImpact = parseRupeesToWire(text(form, 'costImpact'), 'Cost impact');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }
  const description = optionalText(form, 'description');
  const result = await load(await apiAsCaller(), API_ROUTES.editChangeOrder, {
    params: { projectId, changeOrderId },
    body: { number, title, costImpact, expectedVersion, description: description ?? '' },
  });
  if (result.kind !== 'ok') {
    rereadOnConflict(result, `/projects/${projectId}/change-orders`);
    return refused(result);
  }
  revalidatePath(`/projects/${projectId}/change-orders`);
  redirect(`/projects/${projectId}/change-orders`);
}

/** Withdraw it, from anywhere but signed. */
export async function withdrawChangeOrder(
  projectId: string,
  changeOrderId: string,
  expectedVersion: number,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.withdrawChangeOrder, {
    params: { projectId, changeOrderId },
    body: { expectedVersion },
  });
  if (result.kind !== 'ok') {
    rereadOnConflict(result, `/projects/${projectId}/change-orders`);
    return refused(result);
  }
  revalidatePath(`/projects/${projectId}/change-orders`);
  revalidatePath('/approvals');
  return succeeded('Withdrawn.');
}

/** A client's no, back to a draft. */
export async function reviseChangeOrder(
  projectId: string,
  changeOrderId: string,
  expectedVersion: number,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.reviseChangeOrder, {
    params: { projectId, changeOrderId },
    body: { expectedVersion },
  });
  if (result.kind !== 'ok') {
    rereadOnConflict(result, `/projects/${projectId}/change-orders`);
    return refused(result);
  }
  revalidatePath(`/projects/${projectId}/change-orders`);
  return succeeded('Back to a draft. Change it, and send it again.');
}
