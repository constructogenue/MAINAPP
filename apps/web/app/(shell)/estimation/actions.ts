'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { MoneyInputError, parsePercentToBasisPoints, parseRupeesToWire } from '@cog/money';
import { apiAsCaller } from '../../../lib/api';
import { plainRefusal } from '../../../lib/plain-refusal';
import {
  type ActionState,
  failed,
  load,
  optionalText,
  refused,
  succeeded,
  text,
} from '@cog/design-system';
import { FACTORS } from './factors';
import { revalidateAfter } from '../../../lib/revalidate';

/** The five figures, as `plainRefusal` says them: rupees and paise for the three costs, two places for the two rates. */
const PLAIN = {
  [FACTORS.material]: { example: '4500.13' },
  [FACTORS.labour]: { example: '4500.13' },
  [FACTORS.equipment]: { example: '4500.13' },
  [FACTORS.overhead]: { example: '6.5', percent: true },
  [FACTORS.margin]: { example: '15', percent: true },
} as const;

/**
 * Rate analysis.
 *
 * **The rate is the answer, not an input.** The form sends the four factors and
 * two rates; the server computes the breakdown and stores it. Sending a
 * `baseRate` is refused — the endpoint has no field for one and a test asserts
 * a supplied rate is ignored.
 *
 * **Rounding happens once per component.** EST-01: the legacy rounds `baseRate`
 * to whole rupees mid-formula and then applies GST to the rounded figure and
 * rounds again (`estimationCalculations.js:20-23`), on floats. That is why the
 * same four factors give three different answers in three places, and why
 * PO-17 — which of the three figures the customer has been quoted — is still
 * open.
 *
 * **There is no GST field.** RATE-03 is fixed by omission: whether a BOQ rate
 * carries GST is PO-16, and a default of 18% would settle it by accident.
 */
export async function createEstimationItem(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const itemName = text(form, 'itemName');
  const uom = text(form, 'uom');
  if (itemName.length === 0 || uom.length === 0) {
    return failed('An item name and a unit are both required.');
  }

  let materialCost: string;
  let labourCost: string;
  let equipmentCost: string;
  let overheadBp: number;
  let marginBp: number;
  try {
    // each figure is named by the label the form prints (`forms.tsx`), so a refusal names the box the person typed in
    materialCost = parseRupeesToWire(text(form, 'materialCost'), FACTORS.material);
    labourCost = parseRupeesToWire(text(form, 'labourCost'), FACTORS.labour);
    equipmentCost = parseRupeesToWire(text(form, 'equipmentCost'), FACTORS.equipment);
    overheadBp = parsePercentToBasisPoints(text(form, 'overheadPct'), FACTORS.overhead);
    marginBp = parsePercentToBasisPoints(text(form, 'marginPct'), FACTORS.margin);
  } catch (error) {
    // in the screen's words, as every money form says it (D-16, CF-RG-102)
    if (error instanceof MoneyInputError) return failed(plainRefusal(error, PLAIN));
    throw error;
  }

  const result = await load(await apiAsCaller(), API_ROUTES.createEstimationItem, {
    body: {
      itemName,
      uom,
      materialCost,
      labourCost,
      equipmentCost,
      overheadBp,
      marginBp,
      ...(optionalText(form, 'trade') === undefined ? {} : { trade: text(form, 'trade') }),
      ...(optionalText(form, 'benchmark') === undefined
        ? {}
        : { benchmark: text(form, 'benchmark') }),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/estimation');
  return succeeded('Analysed and stored.');
}

export async function deleteEstimationItem(itemId: string, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.deleteEstimationItem, { params: { itemId } });
  revalidateAfter(result, '/estimation');
  if (result.kind === 'refused' && result.error.code === 'NOT_FOUND') return failed('That item was already removed.');
  if (result.kind !== 'ok') return refused(result);
  return succeeded('Deleted.');
}
