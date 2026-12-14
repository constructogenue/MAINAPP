'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { MoneyInputError, parseRupeesToWire } from '@cog/money';
import { failed, idempotencyKeyFrom, load, optionalText, refused, succeeded, text, type ActionState } from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';

export async function createPaymentRequestAction(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const vendorId = text(form, 'vendorId');
  const vendorName = text(form, 'vendorName');
  if (!vendorId || !vendorName) {
    return failed('Please select a vendor.');
  }

  let requestedAmount: string;
  let tdsAmount = '0';
  try {
    requestedAmount = parseRupeesToWire(text(form, 'requestedAmount'), 'Requested amount');
    const rawTds = optionalText(form, 'tdsAmount');
    if (rawTds !== undefined) {
      tdsAmount = parseRupeesToWire(rawTds, 'TDS amount');
    }
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }

  if (BigInt(requestedAmount) <= 0n || BigInt(tdsAmount) < 0n || BigInt(tdsAmount) > BigInt(requestedAmount)) {
    return failed('Enter a positive amount and TDS between zero and the requested amount.');
  }
  const purchaseOrderId = optionalText(form, 'purchaseOrderId') ?? null;
  const poNumber = optionalText(form, 'poNumber') ?? '';
  const poValue = optionalText(form, 'poValue') ?? '0';
  const projectId = optionalText(form, 'projectId') ?? null;
  const projectName = optionalText(form, 'projectName') ?? '';
  const paymentMode = optionalText(form, 'paymentMode') ?? 'NEFT';
  const remarks = optionalText(form, 'remarks') ?? '';

  const res = await load(await apiAsCaller(), API_ROUTES.createPaymentRequest, {
    idempotencyKey: idempotencyKeyFrom(form),
    body: {
      vendorId,
      vendorName,
      projectId,
      projectName,
      purchaseOrderId,
      poNumber,
      poValue,
      paymentMode,
      requestedAmount,
      tdsAmount,
      remarks,
    },
  });
  if (res.kind !== 'ok') return refused(res);

  revalidatePath('/money/payments');
  revalidatePath('/reports');
  return succeeded(`Payment request ${res.data.requestNo} raised into Procurement review.`);
}

export async function decidePaymentRequestAction(
  requestId: string,
  expectedStage: string,
  decision: 'approve' | 'reject',
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  if (expectedStage !== 'procurement' && expectedStage !== 'finance' && expectedStage !== 'director') return failed('Refresh this request.');
  const reason = text(form, 'reason').trim();
  if (decision === 'reject' && !reason) return failed('Enter a reason for rejection.');
  let values: { approvedAmount?: string; tdsAmount?: string } = {};
  if (decision === 'approve') {
    try {
      const approvedAmount = parseRupeesToWire(text(form, 'approvedAmount'), 'Approved amount');
      const tdsAmount = parseRupeesToWire(text(form, 'tdsAmount') || '0', 'TDS');
      if (BigInt(approvedAmount) <= 0n || BigInt(tdsAmount) < 0n || BigInt(tdsAmount) > BigInt(approvedAmount)) return failed('Check the approved amount and TDS.');
      values = { approvedAmount, tdsAmount };
    } catch (error) {
      if (error instanceof MoneyInputError) return failed(error.message);
      throw error;
    }
  }
  const res = await load(await apiAsCaller(), API_ROUTES.decidePaymentRequest, {
    params: { requestId },
    body: { decision, expectedStage, reason, ...values },
  });
  if (res.kind !== 'ok') return refused(res);

  revalidatePath('/money/payments');
  revalidatePath('/reports');
  return succeeded(
    decision === 'reject'
      ? `${res.data.requestNo} rejected.`
      : `${res.data.requestNo} moved to ${res.data.stage}.`,
  );
}

export async function batchApprovePaymentRequestsAction(
  items: ReadonlyArray<{ id: string; stage: string; requestedAmount: string; tdsAmount: string }>,
): Promise<{ approved: number; failed: number; message: string }> {
  const client = await apiAsCaller();
  let approved = 0;
  let failedCount = 0;
  let lastError = '';
  for (const item of items) {
    if (item.stage !== 'procurement' && item.stage !== 'finance' && item.stage !== 'director') continue;
    const res = await load(client, API_ROUTES.decidePaymentRequest, {
      params: { requestId: item.id },
      body: {
        decision: 'approve',
        expectedStage: item.stage,
        reason: '',
        approvedAmount: item.requestedAmount,
        tdsAmount: item.tdsAmount,
      },
    });
    if (res.kind === 'ok') approved++;
    else {
      failedCount++;
      lastError = res.kind === 'refused' ? res.error.message : 'API unreachable';
    }
  }
  revalidatePath('/money/payments');
  revalidatePath('/reports');
  const message =
    failedCount > 0
      ? `Approved ${approved} of ${items.length} requests. ${failedCount} failed${lastError ? `: ${lastError}` : ''}.`
      : `Approved ${approved} payment request${approved === 1 ? '' : 's'}.`;
  return { approved, failed: failedCount, message };
}

export async function remitPaymentRequestAction(
  requestId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const utrReference = text(form, 'utrReference');
  const paidOn = text(form, 'paidOn');
  if (!utrReference || !paidOn) {
    return failed('UTR / Reference and Paid date are required.');
  }

  const res = await load(await apiAsCaller(), API_ROUTES.remitPaymentRequest, {
    params: { requestId },
    body: { utrReference, paidOn },
  });
  if (res.kind !== 'ok') return refused(res);

  revalidatePath('/reports');
  revalidatePath('/money/payments');
  revalidatePath('/purchase-orders');
  revalidatePath('/projects');
  return succeeded(`${res.data.requestNo} remitted (${res.data.utrReference}) and posted.`);
}

export async function postPaymentRequestAction(requestId: string): Promise<ActionState> {
  const res = await load(await apiAsCaller(), API_ROUTES.postPaymentRequest, {
    params: { requestId },
  });
  if (res.kind !== 'ok') return refused(res);

  revalidatePath('/reports');
  revalidatePath('/money/payments');
  return succeeded(`${res.data.requestNo} marked as Posted.`);
}
