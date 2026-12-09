'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { API_ROUTES } from '@cog/contracts';
import { MoneyInputError, parseRupeesToWire } from '@cog/money';
import { apiAsCaller } from '../../../../lib/api';
import {
  failed,
  idempotencyKeyFrom,
  load,
  optionalText,
  refused,
  succeeded,
  text,
  type ActionState,
} from '@cog/design-system';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Raise a tax invoice, then open it. Rupees typed are parsed to paise here and
 * nowhere else; the GST, the heads and the number are the server's, and so is
 * every refusal — no GSTIN on file, no rate loaded, production refusing a
 * provisional rate.
 */
export async function raiseInvoice(_previous: ActionState, form: FormData): Promise<ActionState> {
  let taxableAmount: string;
  try {
    taxableAmount = parseRupeesToWire(text(form, 'taxableAmount'), 'Taxable value');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }
  const projectId = text(form, 'projectId');
  const invoiceDate = text(form, 'invoiceDate');
  const expectedOn = text(form, 'expectedOn');
  const certifiedOn = optionalText(form, 'certifiedOn');
  if (projectId === '') return failed('Choose the project this invoice bills.');
  if (!ISO_DATE.test(invoiceDate) || !ISO_DATE.test(expectedOn)) {
    return failed('The invoice date and the date payment is expected are both required.');
  }
  const gstin = optionalText(form, 'clientGstin');
  // the recipient's address the invoice is issued with (Rule 46(e)); none when left blank
  const address = optionalText(form, 'clientAddress');
  // what it bills, when drawn inside a project (J-15-INV): the server checks it is the project's own
  const milestoneId = optionalText(form, 'milestoneId');
  const changeOrderId = optionalText(form, 'changeOrderId');

  const result = await load(await apiAsCaller(), API_ROUTES.raiseClientInvoice, {
    idempotencyKey: idempotencyKeyFrom(form),
    body: {
      projectId,
      invoiceDate,
      expectedOn,
      certifiedOn: certifiedOn ?? null,
      description: text(form, 'description'),
      taxableAmount,
      placeOfSupply: text(form, 'placeOfSupply'),
      clientGstin: gstin === undefined ? null : gstin.toUpperCase(),
      ...(address === undefined ? {} : { clientAddress: address }),
      ...(milestoneId === undefined ? {} : { milestoneId }),
      ...(changeOrderId === undefined ? {} : { changeOrderId }),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/money/client-billing');
  revalidatePath(`/projects/${projectId}/client-billing`);
  // what it bills shows "Billed on" it there (J-15-INV)
  revalidatePath(`/projects/${projectId}/milestones`);
  revalidatePath(`/projects/${projectId}/change-orders`);
  // raised from a project's own Client billing: stay in the project, with the new invoice open (CF-MNY-13)
  redirect(form.get('inProject') === '1' ? `/projects/${projectId}/client-billing?invoice=${result.data.id}` : `/money/client-billing?invoice=${result.data.id}`);
}

export async function recordReceipt(invoiceId: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  let amount: string;
  let tdsDeducted: string | undefined;
  try {
    amount = parseRupeesToWire(text(form, 'amount'), 'Received');
    const typedTds = text(form, 'tdsDeducted');
    if (typedTds !== '') tdsDeducted = parseRupeesToWire(typedTds, 'Tax deducted by the client');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }
  const receivedOn = text(form, 'receivedOn');
  if (!ISO_DATE.test(receivedOn)) return failed('The date it was received is required.');

  const result = await load(await apiAsCaller(), API_ROUTES.recordClientReceipt, {
    idempotencyKey: idempotencyKeyFrom(form),
    params: { invoiceId },
    body: { receivedOn, amount, ...(tdsDeducted === undefined ? {} : { tdsDeducted }), reference: text(form, 'reference') },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/money/client-billing');
  // and the invoice's project's own list, which is where it may have been done from (as the raise does)
  revalidatePath(`/projects/${result.data.projectId}/client-billing`);
  return succeeded(`Recorded against ${result.data.number}.`);
}

export async function cancelInvoice(invoiceId: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  const reason = text(form, 'reason');
  if (reason === '') return failed('Say why it is cancelled.');

  const result = await load(await apiAsCaller(), API_ROUTES.cancelClientInvoice, {
    params: { invoiceId },
    body: { reason },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/money/client-billing');
  // and the invoice's project's own list, which is where it may have been done from (as the raise does)
  revalidatePath(`/projects/${result.data.projectId}/client-billing`);
  // a cancelled invoice bills nothing, so what it billed stops showing "Billed on" it (J-15-INV)
  revalidatePath(`/projects/${result.data.projectId}/milestones`);
  revalidatePath(`/projects/${result.data.projectId}/change-orders`);
  return succeeded(`${result.data.number} is cancelled. Its number is not issued again.`);
}
