import { formatBasisPoints } from '@cog/money';
import { labelOf, ORDER_STATES, SITE_CONDITIONS } from '@cog/design-system';
import { leadStageLabel } from '../app/(shell)/crm/stage';
import { healthLabel, projectStateLabel, variationLabel } from '../app/(shell)/projects/vocabulary';

/**
 * The words an exported file prints where a screen prints a word (O-15). A file read by somebody who never saw the
 * stored key — `proposal_shared`, `pending_approval`, 200 for 2% — says what the screen says. Each map below is the
 * screen's own where the screen has one (the lead stage, the project state, the variation state, the order state, the
 * site condition); the rest are written out from the screen that draws them, named beside each.
 *
 * A value no map knows is written as a sentence from its key rather than as the key: `warm_shell` is "Warm shell".
 */

/** A stored key as a sentence: `site_visit` → "Site visit". */
export function sentence(key: string): string {
  const spaced = key.replace(/[_-]+/g, ' ').trim();
  return spaced === '' ? '' : `${spaced.charAt(0).toUpperCase()}${spaced.slice(1)}`;
}

/** A lead's stage, as the pipeline words it. */
export const stageWord = (stage: string): string => leadStageLabel(stage);

/** What a lead's next step is (the lead form's choice). */
export const nextStepWord = (kind: string | null): string => (kind === null ? '' : sentence(kind));

/** A project's state, and its health band, as the projects list words them. */
export const projectStateWord = (state: string): string => projectStateLabel(state);
export const healthWord = (band: string): string => healthLabel(band);

/** The margin figure's status (`projectRollup`): complete, partial, or no BOQ to measure against. */
export const marginWord = (status: string): string => (status === 'no-boq' ? 'No BOQ' : sentence(status));

/** An order's state, as the Orders list words it. */
export const orderStateWord = (state: string): string => labelOf(ORDER_STATES, state);

/** A vendor's status and a retention holding's stage: the key as a word. */
export const statusWord = (status: string): string => sentence(status);

/**
 * A vendor bill's state as the Bills list's pill reads it: paid, due or overdue once acknowledged, returned, and
 * otherwise waiting to be acknowledged. `today` is the IST day the file is dated.
 */
export function billStateWord(bill: { readonly state: string; readonly paidOn: string | null; readonly dueOn: string | null }, today: string): string {
  if (bill.paidOn !== null) return 'Paid';
  if (bill.state === 'acknowledged') return bill.dueOn !== null && bill.dueOn < today ? 'Overdue' : 'Due';
  if (bill.state === 'returned') return 'Returned';
  return 'To acknowledge';
}

/** A variation's state, as the Variations page words it. */
export const variationStateWord = (state: string): string => variationLabel(state);

/** A survey's site condition, as the survey form words it. */
export const siteConditionWord = (condition: string): string => labelOf(SITE_CONDITIONS, condition);

/** A rate held as basis points, as a percentage: 200 → "2%". An absent rate is an empty cell. */
export const rateWord = (bp: number | null): string => (bp === null ? '' : formatBasisPoints(bp));

/**
 * The GST state codes (the first two digits of a GSTIN, and a tax invoice's place of supply), with the state each names.
 * A code this list does not hold is written as the code alone.
 */
const GST_STATE: Readonly<Record<string, string>> = {
  '01': 'Jammu and Kashmir',
  '02': 'Himachal Pradesh',
  '03': 'Punjab',
  '04': 'Chandigarh',
  '05': 'Uttarakhand',
  '06': 'Haryana',
  '07': 'Delhi',
  '08': 'Rajasthan',
  '09': 'Uttar Pradesh',
  '10': 'Bihar',
  '11': 'Sikkim',
  '12': 'Arunachal Pradesh',
  '13': 'Nagaland',
  '14': 'Manipur',
  '15': 'Mizoram',
  '16': 'Tripura',
  '17': 'Meghalaya',
  '18': 'Assam',
  '19': 'West Bengal',
  '20': 'Jharkhand',
  '21': 'Odisha',
  '22': 'Chhattisgarh',
  '23': 'Madhya Pradesh',
  '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu',
  '27': 'Maharashtra',
  '29': 'Karnataka',
  '30': 'Goa',
  '31': 'Lakshadweep',
  '32': 'Kerala',
  '33': 'Tamil Nadu',
  '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands',
  '36': 'Telangana',
  '37': 'Andhra Pradesh',
  '38': 'Ladakh',
  '97': 'Other Territory',
  '99': 'Centre Jurisdiction',
};

/** A place of supply: the state's name with its code, "Maharashtra (27)". */
export function placeOfSupplyWord(code: string): string {
  const state = GST_STATE[code];
  return state === undefined ? code : `${state} (${code})`;
}
