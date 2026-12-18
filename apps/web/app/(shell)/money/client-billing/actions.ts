'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { API_ROUTES, type ClientDocType } from '@cog/contracts';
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

const SALES_ROUTE: Record<ClientDocType, string> = {
  quote: '/sales/quotations',
  proforma: '/sales/proforma-invoices',
  tax_invoice: '/sales/invoices',
};

function revalidateCommercialPaths(projectId: string) {
  revalidatePath('/sales/quotations');
  revalidatePath('/sales/proforma-invoices');
  revalidatePath('/sales/invoices');
  revalidatePath('/sales/inflows');
  revalidatePath('/money/client-billing');
  revalidatePath(`/projects/${projectId}/client-billing`);
}

/**
 * Raise a quote, proforma invoice, or tax invoice, then open it.
 */
export async function raiseInvoice(_previous: ActionState, form: FormData): Promise<ActionState> {
  let taxableAmount: string;
  try {
    taxableAmount = parseRupeesToWire(text(form, 'taxableAmount'), 'Taxable value');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }
  const docTypeRaw = text(form, 'docType');
  const docType: ClientDocType =
    docTypeRaw === 'quote' || docTypeRaw === 'proforma' ? docTypeRaw : 'tax_invoice';
  const projectId = text(form, 'projectId');
  const invoiceDate = text(form, 'invoiceDate');
  const expectedOn = text(form, 'expectedOn');
  const validUntil = optionalText(form, 'validUntil');
  const certifiedOn = optionalText(form, 'certifiedOn');
  if (projectId === '') return failed('Choose the project this document belongs to.');
  if (!ISO_DATE.test(invoiceDate) || !ISO_DATE.test(expectedOn)) {
    return failed('The document date and expected/valid date are both required.');
  }
  const gstin = optionalText(form, 'clientGstin');
  const clientEmail = optionalText(form, 'clientEmail');
  const address = optionalText(form, 'clientAddress');
  const paymentTerms = optionalText(form, 'paymentTerms');
  const milestoneId = optionalText(form, 'milestoneId');
  const changeOrderId = optionalText(form, 'changeOrderId');

  let lineItems: Array<{ description: string; hsnSac?: string; qty: number; unit: string; ratePaise: string; amountPaise: string }> | undefined;
  const lineItemsRaw = optionalText(form, 'lineItemsJson');
  if (lineItemsRaw) {
    try {
      const parsed = JSON.parse(lineItemsRaw);
      if (Array.isArray(parsed) && parsed.length > 0) lineItems = parsed;
    } catch {
      // ignore invalid JSON
    }
  }

  const result = await load(await apiAsCaller(), API_ROUTES.raiseClientInvoice, {
    idempotencyKey: idempotencyKeyFrom(form),
    body: {
      docType,
      projectId,
      invoiceDate,
      expectedOn,
      ...(validUntil === undefined ? {} : { validUntil }),
      certifiedOn: certifiedOn ?? null,
      description: text(form, 'description'),
      ...(paymentTerms === undefined ? {} : { paymentTerms }),
      ...(lineItems === undefined ? {} : { lineItems }),
      taxableAmount,
      placeOfSupply: text(form, 'placeOfSupply'),
      clientGstin: gstin === undefined ? null : gstin.toUpperCase(),
      ...(clientEmail === undefined ? {} : { clientEmail }),
      ...(address === undefined ? {} : { clientAddress: address }),
      ...(milestoneId === undefined ? {} : { milestoneId }),
      ...(changeOrderId === undefined ? {} : { changeOrderId }),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidateCommercialPaths(projectId);
  revalidatePath(`/projects/${projectId}/milestones`);
  revalidatePath(`/projects/${projectId}/change-orders`);
  redirect(
    form.get('inProject') === '1'
      ? `/projects/${projectId}/client-billing?docType=${docType}&invoice=${result.data.id}`
      : `${SALES_ROUTE[docType]}?invoice=${result.data.id}`,
  );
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
  revalidatePath(`/projects/${result.data.projectId}/client-billing`);
  revalidatePath(`/projects/${result.data.projectId}/milestones`);
  revalidatePath(`/projects/${result.data.projectId}/change-orders`);
  return succeeded(`${result.data.number} is cancelled. Its number is not issued again.`);
}

export async function sendClientDoc(invoiceId: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  const recipientEmail = text(form, 'recipientEmail');
  if (!recipientEmail || !recipientEmail.includes('@')) return failed('Enter a valid client email address.');
  const subject = optionalText(form, 'subject');
  const message = optionalText(form, 'message');

  const result = await load(await apiAsCaller(), API_ROUTES.sendClientInvoice, {
    params: { invoiceId },
    body: {
      recipientEmail,
      ...(subject === undefined ? {} : { subject }),
      ...(message === undefined ? {} : { message }),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/money/client-billing');
  revalidatePath(`/projects/${result.data.invoice.projectId}/client-billing`);
  return succeeded(
    result.data.dispatched
      ? `Sent ${result.data.invoice.number} to ${recipientEmail} via ${result.data.channel}.`
      : `Recorded send of ${result.data.invoice.number} to ${recipientEmail}.`,
  );
}

export async function convertClientDoc(
  invoiceId: string,
  targetType: 'proforma' | 'tax_invoice',
  inProject: boolean,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.convertClientInvoice, {
    params: { invoiceId },
    body: { targetType },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidateCommercialPaths(result.data.projectId);
  redirect(
    inProject
      ? `/projects/${result.data.projectId}/client-billing?docType=${targetType}&invoice=${result.data.id}`
      : `${SALES_ROUTE[targetType]}?invoice=${result.data.id}`,
  );
}
