'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../../../lib/api';
import { rereadOnConflict } from '../../../../../lib/conflict';
import {
  failed,
  load,
  refused,
  succeeded,
  text,
  type ActionState,
  wholeOrNull,
} from '@cog/design-system';
import { MoneyInputError, formatIndianRupees, parseRupeesToWire } from '@cog/money';
import { plainRefusal } from '../../../../../lib/plain-refusal';

/** The price field's refusals in the screen's words (D-16). */
const PRICE = { 'Unit price': {}, 'Price difference': {} } as const;

function amountOrNull(raw: string, field: string): string | null | { readonly refusal: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    return parseRupeesToWire(trimmed, field);
  } catch (error) {
    // the parser's own words: the field and the reason (CF-RG-102)
    if (error instanceof MoneyInputError) return { refusal: plainRefusal(error, PRICE) };
    throw error;
  }
}

export async function addSelection(_previous: ActionState, form: FormData): Promise<ActionState> {
  const projectId = text(form, 'projectId');
  const itemName = text(form, 'itemName');
  if (projectId === '') return failed('A project is required.');
  if (itemName === '') return failed('An item needs a name.');

  const price = amountOrNull(text(form, 'unitPrice'), 'Unit price');
  if (typeof price === 'object' && price !== null) return failed(price.refusal);

  const quantityRaw = text(form, 'quantity');
  const leadRaw = text(form, 'leadTimeWeeks');
  const quantity = quantityRaw === '' ? null : wholeOrNull(quantityRaw);
  const leadTimeWeeks = leadRaw === '' ? null : wholeOrNull(leadRaw);
  if (quantityRaw !== '' && quantity === null) return failed('A quantity is a whole number.');
  if (leadRaw !== '' && leadTimeWeeks === null) return failed('A lead time is a whole number of weeks.');

  const deadline = text(form, 'decisionDeadline');
  const result = await load(await apiAsCaller(), API_ROUTES.addSelection, {
    params: { projectId },
    body: {
      itemName,
      roomLabel: text(form, 'roomLabel'),
      modelSku: text(form, 'modelSku'),
      finish: text(form, 'finish'),
      unitPricePaise: price,
      quantity,
      leadTimeWeeks,
      decisionDeadline: deadline === '' ? null : deadline,
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/selections`);
  return succeeded(`${itemName} proposed.`);
}

export async function decideSelection(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const selectionId = text(form, 'selectionId');
  const projectId = text(form, 'projectId');
  const decision = text(form, 'decision');
  if (selectionId === '' || projectId === '') return failed('A selection is required.');
  if (decision !== 'approved' && decision !== 'rejected' && decision !== 'alternative_requested') {
    return failed('Say what the decision is.');
  }

  const result = await load(await apiAsCaller(), API_ROUTES.decideSelection, {
    params: { selectionId },
    body: { decision, note: text(form, 'note') },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/selections`);
  return succeeded(
    decision === 'approved'
      ? 'Approved and frozen. Changing it now means proposing an alternative.'
      : 'Recorded.',
  );
}

/**
 * Propose an alternative.
 *
 * The sign is composed from a direction and an amount rather than typed into
 * one field. A leading minus is the character people miss, and missing it here
 * turns a saving into an increase on somebody's contract.
 */
export async function proposeSubstitution(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const selectionId = text(form, 'selectionId');
  const projectId = text(form, 'projectId');
  const proposedSpec = text(form, 'proposedSpec');
  if (selectionId === '' || projectId === '') return failed('A selection is required.');
  if (proposedSpec === '') return failed('Say what should be used instead.');

  const amount = text(form, 'priceDelta');
  let priceDeltaPaise = '0';
  // "Costs more" or "Costs less" says which way; a minus or a plus typed as well would turn a saving into an increase, or the
  // other way, on somebody's contract (CF-RG-105). Refused on the field, never guessed at: a sign typed first, and a minus
  // anywhere the figure is read from ("\u20b9-50,000", "- \u20b950,000"), which the parser takes as a negative amount
  const signed = 'Price difference: type the amount without a sign. Costs more or Costs less says which way.';
  if (/^\s*[-+\u2212]/.test(amount)) return failed(signed, { priceDelta: signed });
  if (amount !== '') {
    try {
      const wire = parseRupeesToWire(amount, 'Price difference');
      if (wire.startsWith('-')) return failed(signed, { priceDelta: signed });
      // nothing cheaper is still nothing: "-0" is not a money string (`paiseInput`)
      priceDeltaPaise = text(form, 'direction') === 'less' && wire !== '0' ? `-${wire}` : wire;
    } catch (error) {
      if (error instanceof MoneyInputError) return failed(plainRefusal(error, PRICE));
      throw error;
    }
  }

  const daysRaw = text(form, 'leadTimeDeltaDays');
  // Negative is allowed here and `parseWholeNumber` refuses a sign, so the
  // minus is peeled off and put back. The alternative is a second parser for
  // signed integers, which is a second place to get a sign wrong.
  const negative = daysRaw.startsWith('-');
  const magnitude = negative ? daysRaw.slice(1) : daysRaw;
  const parsed = magnitude === '' ? 0 : wholeOrNull(magnitude);
  if (parsed === null) return failed('A lead-time difference is a whole number of days.');
  const leadTimeDeltaDays = negative ? -parsed : parsed;

  const result = await load(await apiAsCaller(), API_ROUTES.proposeSubstitution, {
    params: { selectionId },
    body: { proposedSpec, reason: text(form, 'reason'), priceDeltaPaise, leadTimeDeltaDays },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/selections`);
  return succeeded('Proposed. It changes nothing until somebody approves it.');
}

export async function decideSubstitution(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const substitutionId = text(form, 'substitutionId');
  const projectId = text(form, 'projectId');
  if (substitutionId === '' || projectId === '') return failed('An alternative is required.');

  const result = await load(await apiAsCaller(), API_ROUTES.decideSubstitution, {
    params: { substitutionId },
    body: { approve: text(form, 'approve') === 'yes' },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/selections`);
  if (!result.data.applied) return succeeded('Refused. Nothing changed.');
  // the price difference is raised as a draft variation (J-09): the Variations page lists it
  revalidatePath(`/projects/${projectId}/change-orders`);
  const raised = result.data.variationNumber === null ? '' : ` ${result.data.variationNumber} is raised as a draft variation for the difference.`;
  return succeeded(
    result.data.newUnitPricePaise === null
      ? `Approved. The selection now carries the alternative.${raised}`
      : `Approved. The unit price is now ${formatIndianRupees(result.data.newUnitPricePaise)}.${raised}`,
  );
}

/**
 * Change an item the client has not approved (CF-PRJ-16): it is proposed again. The fields are the proposal's, written
 * whole, as on Propose it.
 */
export async function reviseSelection(_previous: ActionState, form: FormData): Promise<ActionState> {
  const projectId = text(form, 'projectId');
  const selectionId = text(form, 'selectionId');
  const itemName = text(form, 'itemName');
  if (projectId === '' || selectionId === '') return failed('A selection is required.');
  if (itemName === '') return failed('An item needs a name.');

  const price = amountOrNull(text(form, 'unitPrice'), 'Unit price');
  if (typeof price === 'object' && price !== null) return failed(price.refusal);
  const quantityRaw = text(form, 'quantity');
  const leadRaw = text(form, 'leadTimeWeeks');
  const quantity = quantityRaw === '' ? null : wholeOrNull(quantityRaw);
  const leadTimeWeeks = leadRaw === '' ? null : wholeOrNull(leadRaw);
  if (quantityRaw !== '' && quantity === null) return failed('A quantity is a whole number.');
  if (leadRaw !== '' && leadTimeWeeks === null) return failed('A lead time is a whole number of weeks.');
  const deadline = text(form, 'decisionDeadline');
  // the item's version this page read: a revise is written whole, so one over a newer item is refused (409), not applied
  const expectedVersion = wholeOrNull(text(form, 'expectedVersion'));
  if (expectedVersion === null || expectedVersion < 1) return failed('This page lost track of the item it showed. Reload it.');

  const result = await load(await apiAsCaller(), API_ROUTES.reviseSelection, {
    params: { selectionId },
    body: {
      itemName,
      modelSku: text(form, 'modelSku'),
      finish: text(form, 'finish'),
      unitPricePaise: price,
      quantity,
      leadTimeWeeks,
      decisionDeadline: deadline === '' ? null : deadline,
      expectedVersion,
    },
  });
  if (result.kind !== 'ok') {
    // the item moved since this page read it: the page reads it again, so it shows the item as it is now (CF-PRJ-26)
    rereadOnConflict(result, `/projects/${projectId}/selections`);
    return refused(result);
  }
  revalidatePath(`/projects/${projectId}/selections`);
  return succeeded(`${itemName} changed and proposed again.`);
}
