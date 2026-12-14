'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { API_ROUTES, type PurchaseOrderLineInput } from '@cog/contracts';
import {
  MoneyInputError,
  formatQuantity,
  parsePercentToBasisPoints,
  parseQuantityToParts,
  parseRupeesToWire,
  parseWholeNumber,
} from '@cog/money';
import { apiAsCaller, apiBaseUrl, thisBrowser } from '../../../lib/api';
import { currentCredential } from '../../../lib/session';
import {
  type ActionState,
  failed,
  idempotencyKeyFrom,
  load,
  optionalText,
  type PricedState,
  refused,
  succeeded,
  text,
} from '@cog/design-system';
import { revalidateAfter } from '../../../lib/revalidate';
import { plainRefusal } from '../../../lib/plain-refusal';

/**
 * Purchase-order writes.
 *
 * **The form sends lines. It does not send a total, and it cannot.**
 * `createPurchaseOrderInput` has no field for one — the server computes
 * `taxable`, `gst` and `gross` from the lines, and that is the whole of
 * ADR-0014's authority inversion made concrete.
 *
 * The legacy computes the totals in the browser and sends them:
 * `poValue: netPayable` (`POFormModal.js:429`), where `netPayable` is
 * `grandTotal - tdsAmount` from `POsView.js:154` and `tdsAmount` is
 * `Math.round(subtotal * (tdsPct / 100))` from `:153`. So a filed figure was
 * decided in a browser, by a rate typed into a form.
 *
 * **There is no TDS field on this path and there will not be one until
 * CA-05..CA-08 are answered.** A TDS rate applied to a taxable value is a
 * statutory rounding decision; putting a plausible one here to make the screen
 * feel complete is the move that produced the legacy.
 */

interface ParsedLines {
  readonly lines: PurchaseOrderLineInput[];
}

/** Read the repeated line fields a dynamic form submits. */
function readLines(form: FormData): ParsedLines {
  const descriptions = form.getAll('lineDescription').map((v) => String(v));
  const lines: PurchaseOrderLineInput[] = [];

  for (let index = 0; index < descriptions.length; index += 1) {
    const description = (descriptions[index] ?? '').trim();
    if (description.length === 0) continue;

    const quantity = parseQuantityToParts(
      String(form.getAll('lineQuantity')[index] ?? ''),
      `Line ${String(index + 1)} quantity`,
    );
    // the unit the quantity counts, printed beside it on the order (O-01); a blank one is none
    const uom = String(form.getAll('lineUnit')[index] ?? '').trim();
    // the trade a line buys, carried by an edit so it is not dropped (the new-order form has no such field)
    const tradeCode = String(form.getAll('lineTrade')[index] ?? '').trim();
    // which of the order's lines this row is, on an edit: it keeps that line's BOQ link wherever it now sits (CF-PO-03)
    const keeps = String(form.getAll('lineNo')[index] ?? '').trim();
    const lineNo = keeps === '' ? undefined : parseWholeNumber(keeps, `Line ${String(index + 1)} number`);
    lines.push({
      ...(lineNo === undefined || lineNo < 1 ? {} : { lineNo }),
      description,
      hsnSac: String(form.getAll('lineHsnSac')[index] ?? '').trim(),
      ...quantity,
      ...(uom === '' ? {} : { uom }),
      ...(tradeCode === '' ? {} : { tradeCode }),
      unitRate: parseRupeesToWire(
        String(form.getAll('lineUnitRate')[index] ?? ''),
        `Line ${String(index + 1)} rate`,
      ),
      gstRate: parsePercentToBasisPoints(
        String(form.getAll('lineGstPct')[index] ?? '').trim() || '0',
        `Line ${String(index + 1)} GST rate`,
      ),
    });
  }

  return { lines };
}

/**
 * Ask the server what these lines come to, without saving anything.
 *
 * The endpoint that makes the rule visible on screen: the figure a person sees
 * before they commit is produced by the same code that will store it, so there
 * is no second answer to disagree with.
 */
export async function priceOrder(_previous: PricedState, form: FormData): Promise<PricedState> {
  const vendorId = text(form, 'vendorId');
  if (vendorId.length === 0) return { error: 'Choose a vendor.', ok: null, totals: null };

  let parsed: ParsedLines;
  try {
    parsed = readLines(form);
  } catch (error) {
    if (error instanceof MoneyInputError) return { error: error.message, ok: null, totals: null };
    throw error;
  }
  if (parsed.lines.length === 0) {
    return { error: 'Add at least one line.', ok: null, totals: null };
  }

  const result = await load(await apiAsCaller(), API_ROUTES.pricePurchaseOrder, {
    body: { vendorId, lines: parsed.lines },
  });
  if (result.kind !== 'ok') return { ...refused(result), totals: null };

  return { error: null, ok: 'Priced by the server.', totals: result.data };
}

export async function createOrder(_previous: PricedState, form: FormData): Promise<PricedState> {
  const vendorId = text(form, 'vendorId');
  if (vendorId.length === 0) return { error: 'Choose a vendor.', ok: null, totals: null };

  let parsed: ParsedLines;
  try {
    parsed = readLines(form);
  } catch (error) {
    if (error instanceof MoneyInputError) return { error: error.message, ok: null, totals: null };
    throw error;
  }
  if (parsed.lines.length === 0) {
    return { error: 'Add at least one line.', ok: null, totals: null };
  }

  const number = optionalText(form, 'number');
  const projectId = optionalText(form, 'projectId');

  const result = await load(await apiAsCaller(), API_ROUTES.createPurchaseOrder, {
    idempotencyKey: idempotencyKeyFrom(form),
    body: {
      vendorId,
      lines: parsed.lines,
      // Omitted means the server allocates one by bumping a per-tenant counter
      // inside the same transaction that inserts the order. PO-24: the legacy's
      // `peekNextNumber` hands the same number to two people at once.
      ...(number === undefined ? {} : { number }),
      ...(projectId === undefined ? {} : { projectId }),
    },
  });
  if (result.kind !== 'ok') return { ...refused(result), totals: null };

  const paymentTerms = optionalText(form, 'paymentTerms');
  const generalTerms = optionalText(form, 'termsNotes');
  const expectedDeliveryDate = optionalText(form, 'expectedDeliveryDate');
  const referenceNumber = optionalText(form, 'referenceNumber');
  if (paymentTerms || generalTerms || expectedDeliveryDate || referenceNumber) {
    const credential = await currentCredential();
    if (credential) {
      await fetch(`${apiBaseUrl()}/api/v1/purchase-orders/${result.data.id}/terms`, {
        method: 'PATCH',
        headers: {
          ...(await thisBrowser()),
          authorization: `Bearer ${credential}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          ...(paymentTerms !== undefined ? { paymentTerms } : {}),
          ...(generalTerms !== undefined ? { generalTerms } : {}),
          ...(expectedDeliveryDate !== undefined ? { expectedDeliveryDate } : {}),
          ...(referenceNumber !== undefined ? { referenceNumber } : {}),
        }),
        cache: 'no-store',
      }).catch(() => {});
    }
  }

  revalidatePath('/purchase-orders');
  revalidatePath('/');
  return {
    error: null,
    ok: `${result.data.number} created as a draft.`,
    totals: {
      taxable: result.data.taxable,
      gst: result.data.gst,
      gross: result.data.gross,
    },
  };
}

export async function renameOrder(
  id: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const number = text(form, 'number');
  if (number.length === 0) return failed('Enter the new number.');

  let expectedVersion: number;
  try {
    expectedVersion = parseWholeNumber(text(form, 'expectedVersion'), 'Version');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }

  const result = await load(await apiAsCaller(), API_ROUTES.renamePurchaseOrder, {
    params: { id },
    body: { number, expectedVersion },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/purchase-orders');
  // the order's own page, wherever it is opened from, shows the new number too (N-11)
  revalidatePath(`/purchase-orders/${id}`);
  revalidatePath('/projects/[projectId]/orders/[id]', 'page');
  return succeeded(`Renamed to ${result.data.number}.`);
}

/**
 * Correct a draft's lines and vendor (CF-PO-03). The lines are sent in full with the version the page drew, so an order edited
 * since is refused rather than overwritten; the server prices them, and the totals shown after are its own. A figure the parsers
 * refuse, a body the contract refuses and an order that is no longer a draft each answer as a refusal in words, never a throw.
 */
export async function editOrderLines(id: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  const vendorId = text(form, 'vendorId');
  if (vendorId.length === 0) return failed('Choose a vendor.', { vendorId: 'Choose a vendor.' });
  const number = text(form, 'number');
  if (number.length === 0) return failed('The order has no number to keep.');

  let expectedVersion: number;
  let parsed: ParsedLines;
  try {
    expectedVersion = parseWholeNumber(text(form, 'expectedVersion'), 'Version');
    parsed = readLines(form);
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(plainRefusal(error, LINE_FIELDS(form.getAll('lineDescription').length)));
    throw error;
  }
  if (parsed.lines.length === 0) return failed('An order needs at least one line.');

  const result = await load(await apiAsCaller(), API_ROUTES.updatePurchaseOrder, {
    params: { id },
    body: { number, vendorId, lines: parsed.lines, expectedVersion },
  });
  if (result.kind !== 'ok') return refused(result);

  // the order as the firm's Orders show it, and as its project does (N-11)
  revalidatePath('/purchase-orders');
  revalidatePath(`/purchase-orders/${id}`);
  revalidatePath('/projects/[projectId]/orders/[id]', 'page');
  revalidatePath('/');
  return succeeded('Lines saved.');
}

/** The three figures a line holds, as `plainRefusal` says them, for every row the form drew. */
function LINE_FIELDS(rows: number): Record<string, { example: string; percent?: true }> {
  const fields: Record<string, { example: string; percent?: true }> = {};
  for (let n = 1; n <= rows; n += 1) {
    fields[`Line ${String(n)} quantity`] = { example: '12.5' };
    fields[`Line ${String(n)} rate`] = { example: '1,250.00' };
    fields[`Line ${String(n)} GST rate`] = { example: '18', percent: true };
  }
  return fields;
}

/**
 * Send a draft for approval. The engine and its queue were complete, and nothing on a screen could move an order into the state
 * they act on (CF-PO-01). The version is what the page drew: an order edited since is refused, not sent as something else.
 */
export async function sendOrderForApproval(id: string, version: number, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.submitPurchaseOrder, { params: { id }, body: { expectedVersion: version } });
  // and the order as its project shows it (N-11)
  revalidateAfter(result, `/purchase-orders/${id}`, '/purchase-orders', '/approvals', '/', ['/projects/[projectId]/orders/[id]', 'page']);
  return result.kind === 'ok' ? succeeded('Sent for approval.') : refused(result);
}

/** Cancel a draft, pending, or approved order under its optimistic lock. */
export async function cancelOrder(id: string, version: number, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.cancelPurchaseOrder, { params: { id }, body: { expectedVersion: version } });
  revalidateAfter(result, `/purchase-orders/${id}`, '/purchase-orders', '/approvals', '/', ['/projects/[projectId]/orders/[id]', 'page']);
  return result.kind === 'ok' ? succeeded('Order cancelled.') : refused(result);
}

/** Permanently delete a purchase order that has no bills or receipts, then return to the list. */
export async function deleteOrder(id: string, listHref: string, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const credential = await currentCredential();
  if (!credential) return failed('Sign in again to delete this order.');
  const res = await fetch(`${apiBaseUrl()}/api/v1/purchase-orders/${id}`, {
    method: 'DELETE',
    headers: {
      ...(await thisBrowser()),
      authorization: `Bearer ${credential}`,
    },
    cache: 'no-store',
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { message?: string };
    return failed(err.message ?? `Could not delete purchase order (${String(res.status)}).`);
  }
  revalidatePath('/purchase-orders');
  revalidatePath('/');
  revalidatePath(listHref);
  redirect(listHref);
}

/** Duplicate an existing PO (vendor, project, and all line items) as a new Draft PO and open it. */
export async function duplicateOrder(id: string, listHref: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  const client = await apiAsCaller();
  const [poRes, linesRes] = await Promise.all([
    load(client, API_ROUTES.getPurchaseOrder, { params: { id } }),
    load(client, API_ROUTES.purchaseOrderLines, { params: { id } }),
  ]);
  if (poRes.kind !== 'ok') return refused(poRes);
  if (linesRes.kind !== 'ok') return refused(linesRes);

  const po = poRes.data;
  const lines: PurchaseOrderLineInput[] = linesRes.data.items.map((l) => ({
    description: l.description,
    hsnSac: l.hsnSac ?? '',
    ...parseQuantityToParts(formatQuantity(l.quantityMicros), 'Line quantity'),
    ...(l.uom ? { uom: l.uom } : {}),
    ...(l.tradeCode ? { tradeCode: l.tradeCode } : {}),
    unitRate: l.unitRate,
    gstRate: l.gstRate,
  }));
  if (lines.length === 0) return failed('This order has no lines to duplicate.');

  const created = await load(client, API_ROUTES.createPurchaseOrder, {
    idempotencyKey: idempotencyKeyFrom(form),
    body: {
      vendorId: po.vendorId,
      lines,
      ...(po.projectId ? { projectId: po.projectId } : {}),
    },
  });
  if (created.kind !== 'ok') return refused(created);

  revalidatePath('/purchase-orders');
  revalidatePath('/');
  revalidatePath(listHref);
  redirect(`${listHref}/${created.data.id}`);
}
