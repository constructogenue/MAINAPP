'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { API_ROUTES, type RateContractInputWire } from '@cog/contracts';
import { MoneyInputError, parseRupeesToWire } from '@cog/money';
import { apiAsCaller } from '../../../../lib/api';
import {
  idempotencyKeyFrom,
  type ActionState,
  failed,
  IDLE,
  load,
  optionalText,
  refused,
  succeeded,
  text,
} from '@cog/design-system';
import { plainRefusal } from '../../../../lib/plain-refusal';
import { revalidateAfter } from '../../../../lib/revalidate';

/**
 * Recording a rate contract.
 *
 * **The rate is typed in RUPEES and converted here by `packages/money`.** Not
 * because a form is special, but because the alternative is `value * 100` in a
 * browser — a float, and a lint violation. `parseRupeesToWire` throws on
 * anything it cannot represent exactly rather than coercing to zero, and a
 * contracted rate that silently became ₹0 would make every purchase order look
 * like a deviation.
 *
 * One rate per submission. The legacy's form takes an array of items and
 * defaults every field of each — GST 18, minimum quantity 1, lead time 3 days —
 * so a hurried save records five numbers nobody chose. Adding rates one at a
 * time is slower and says what it recorded.
 */
export async function createRateContract(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const vendorId = text(form, 'vendorId');
  const number = text(form, 'number');
  const title = text(form, 'title');
  const tradeCode = text(form, 'tradeCode');
  const description = text(form, 'description');
  const uom = text(form, 'uom');
  const validFrom = text(form, 'validFrom');
  const validTo = text(form, 'validTo');

  if (vendorId.length === 0) return failed('Choose the vendor this contract is with.');
  if (number.length === 0 || title.length === 0) {
    return failed('A contract needs a number and a title.');
  }
  if (tradeCode.length === 0 || validFrom.length === 0 || validTo.length === 0) {
    return failed('A contracted rate needs a trade, and the dates it is valid between.');
  }

  let contractRate: string;
  try {
    contractRate = parseRupeesToWire(text(form, 'contractRate'), 'Contracted rate');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(plainRefusal(error, { 'Contracted rate': { example: '4500.13' } }));
    throw error;
  }

  const result = await load(await apiAsCaller(), API_ROUTES.createRateContract, {
    // the form's own key: a double submit replays the first answer (RPT-F-5)
    idempotencyKey: idempotencyKeyFrom(form),
    body: {
      vendorId,
      number,
      title,
      status: form.get('status') === 'active' ? 'active' : 'draft',
      paymentTerms: optionalText(form, 'paymentTerms') ?? null,
      items: [
        {
          // Uppercased on the server too — this is a convenience, not the
          // control. `elec` never matching `ELEC` is how a check silently finds
          // nothing and looks like a feature nobody uses.
          tradeCode: tradeCode.toUpperCase(),
          description,
          uom,
          contractRate,
          validFrom,
          validTo,
        },
      ],
    },
  });

  if (result.kind !== 'ok') return refused(result, 'items.0.');

  revalidatePath('/vendors/rate-contracts');
  // only what is in force measures anything: this said so of a draft, which prices nothing (CF-PO-09)
  return succeeded(
    result.data.status === 'active'
      ? `Recorded ${result.data.number} for ${result.data.vendorName}. Every purchase-order line ` +
          `naming ${tradeCode.toUpperCase()} for this vendor is now measured against it.`
      : `Recorded ${result.data.number} for ${result.data.vendorName} as a draft. It measures nothing until it is activated.`,
  );
}

/** The contract as the server has it, with one thing changed: PUT replaces it, rates and all. */
async function replaced(contractId: string, change: (body: ContractBody) => ContractBody): Promise<ActionState> {
  const client = await apiAsCaller();
  const read = await load(client, API_ROUTES.getRateContract, { params: { contractId } });
  if (read.kind !== 'ok') return refused(read);
  const c = read.data;
  const body = change({
    number: c.number,
    title: c.title,
    status: c.status as ContractBody['status'],
    paymentTerms: c.paymentTerms,
    notes: c.notes,
    items: c.items.map((i) => ({
      tradeCode: i.tradeCode,
      description: i.description,
      uom: i.uom,
      contractRate: i.contractRatePaise,
      validFrom: i.validFrom,
      validTo: i.validTo,
    })),
  });
  const result = await load(client, API_ROUTES.updateRateContract, { params: { contractId }, body });
  if (result.kind !== 'ok') return refused(result, 'items.0.');
  revalidatePath('/vendors/rate-contracts');
  return IDLE;
}

type ContractBody = Omit<RateContractInputWire, 'vendorId'>;

/** Into force, or out of it. Overlapping rates for one trade are refused, by the server, in its words. */
export async function setRateContractStatus(contractId: string, status: 'active' | 'withdrawn', _previous: ActionState, _form: FormData): Promise<ActionState> {
  return replaced(contractId, (body) => ({ ...body, status }));
}

export async function deleteRateContract(contractId: string, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.deleteRateContract, { params: { contractId } });
  revalidateAfter(result, '/vendors/rate-contracts');
  return result.kind === 'ok' ? IDLE : refused(result);
}

/** The form's fields over the contract's first rate; a contract the API gave more rates to keeps the rest as they are. */
export async function editRateContract(contractId: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  const number = text(form, 'number');
  const title = text(form, 'title');
  const tradeCode = text(form, 'tradeCode');
  const validFrom = text(form, 'validFrom');
  const validTo = text(form, 'validTo');
  if (number.length === 0 || title.length === 0) return failed('A contract needs a number and a title.');
  if (tradeCode.length === 0 || validFrom.length === 0 || validTo.length === 0) {
    return failed('A contracted rate needs a trade, and the dates it is valid between.');
  }
  let contractRate: string;
  try {
    contractRate = parseRupeesToWire(text(form, 'contractRate'), 'Contracted rate');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message, { contractRate: error.message });
    throw error;
  }
  const chosen = form.get('status');
  const status = chosen === 'active' || chosen === 'withdrawn' ? chosen : 'draft';
  const answer = await replaced(contractId, (body) => ({
    ...body,
    number,
    title,
    status,
    paymentTerms: optionalText(form, 'paymentTerms') ?? null,
    items: [
      {
        tradeCode: tradeCode.toUpperCase(),
        description: text(form, 'description'),
        uom: text(form, 'uom'),
        contractRate,
        validFrom,
        validTo,
      },
      ...(body.items ?? []).slice(1),
    ],
  }));
  if (answer.error !== null) return answer;
  redirect('/vendors/rate-contracts');
}
