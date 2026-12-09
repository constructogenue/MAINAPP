'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { MoneyInputError, parseQuantityToParts, parseWholeNumber } from '@cog/money';
import { apiAsCaller } from '../../../../../lib/api';
import { plainRefusal } from '../../../../../lib/plain-refusal';
import { load, refused } from '@cog/design-system';
import { failed, checked, optionalText, succeeded, text, type ActionState } from '@cog/design-system';

/** The survey's dimensions, by the label the form gives each, with how one is typed (D-16). */
const DIMENSIONS = { 'Built-up area': { example: '12500.5' }, 'Carpet area': { example: '10400.5' }, 'Clear height': { example: '10.5' } } as const;

const CONDITIONS = ['bare_shell', 'warm_shell', 'fitted', 'occupied'] as const;
type Condition = (typeof CONDITIONS)[number];

/**
 * A site survey.
 *
 * **Areas are exact integers of millionths of a unit**, not floats. A built-up
 * area in a float reaches the efficiency ratio, the rate analysis and every
 * quantity derived from the survey. The legacy stores `bua_sqft` and
 * `carpet_sqft` as numbers and computes the efficiency ratio three separate
 * times, at two different precisions — `.toFixed(0)` on the card
 * (`SiteRecceView.js:128`) and `.toFixed(1)` in the form and the report
 * (`:496`, `:810`) — so the same survey reads 78% in one place and 78.3% in
 * another.
 *
 * **`conductedBy` is the authenticated principal**, never a name typed into a
 * field. The legacy takes it from a text input.
 */
export async function createRecce(
  projectId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const recceOn = text(form, 'recceOn');
  if (recceOn.length === 0) return failed('A survey date is required.');

  const typedCondition = text(form, 'siteCondition');
  const siteCondition = (CONDITIONS as readonly string[]).includes(typedCondition)
    ? (typedCondition as Condition)
    : undefined;

  function area(name: string, label: string): { whole?: number; millionths?: number } {
    const typed = optionalText(form, name);
    if (typed === undefined) return {};
    const parts = parseQuantityToParts(typed, label);
    return { whole: parts.quantityWhole, millionths: parts.quantityMillionths };
  }

  let bua: { whole?: number; millionths?: number };
  let carpet: { whole?: number; millionths?: number };
  let height: { whole?: number; millionths?: number };
  let numFloors: number | undefined;
  try {
    bua = area('bua', 'Built-up area');
    carpet = area('carpet', 'Carpet area');
    height = area('floorHeight', 'Clear height');
    const typedFloors = optionalText(form, 'numFloors');
    numFloors = typedFloors === undefined ? undefined : parseWholeNumber(typedFloors, 'Floors');
  } catch (error) {
    // each dimension named as the form labels it (D-16), told how a number is typed, with the places it holds said in words
    if (error instanceof MoneyInputError) return failed(plainRefusal(error, DIMENSIONS));
    throw error;
  }

  const result = await load(await apiAsCaller(), API_ROUTES.createRecce, {
    body: {
      projectId,
      recceOn,
      clientPresent: checked(form, 'clientPresent'),
      ...(bua.whole === undefined
        ? {}
        : { buaWhole: bua.whole, buaMillionths: bua.millionths ?? 0 }),
      ...(carpet.whole === undefined
        ? {}
        : { carpetWhole: carpet.whole, carpetMillionths: carpet.millionths ?? 0 }),
      ...(height.whole === undefined
        ? {}
        : { floorHeightWhole: height.whole, floorHeightMillionths: height.millionths ?? 0 }),
      ...(numFloors === undefined ? {} : { numFloors }),
      ...(siteCondition === undefined ? {} : { siteCondition }),
      ...(optionalText(form, 'floorNumber') === undefined
        ? {}
        : { floorNumber: text(form, 'floorNumber') }),
      ...(optionalText(form, 'handoverOn') === undefined
        ? {}
        : { handoverOn: text(form, 'handoverOn') }),
      ...(optionalText(form, 'keyChallenges') === undefined
        ? {}
        : { keyChallenges: text(form, 'keyChallenges') }),
      ...(optionalText(form, 'observations') === undefined
        ? {}
        : { observations: text(form, 'observations') }),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/recce`);
  return succeeded('Survey recorded.');
}

/**
 * A survey's next move (CF-PO-20): submit a draft, approve a submitted one. The server holds which move is next; both moves need only
 * the `site_controls` module, so no role is named here. A survey moved meanwhile is refused in its own words.
 */
export async function moveRecce(
  projectId: string,
  recceId: string,
  move: 'submit' | 'approve',
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  const route = move === 'submit' ? API_ROUTES.submitRecce : API_ROUTES.approveRecce;
  const result = await load(await apiAsCaller(), route, { params: { recceId } });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath(`/projects/${projectId}/recce`);
  return succeeded(move === 'submit' ? 'Submitted.' : 'Approved.');
}
