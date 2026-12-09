import { labelOf, ORDER_STATES, type PillTone } from '@cog/design-system';

/**
 * The order-state vocabulary — `docs/design/00-foundations.html` ("Status —
 * the same closed sets, in the customer's words") and `13-decisions.html`
 * ("Words — the label map"). Never the raw enum with underscores replaced:
 * `pending_approval` is a database value, not a sentence a buyer reads. The
 * words are `ORDER_STATES` in the design system, which the vendor portal reads
 * too; `cancelled` reads "Declined" there (CF-PO-08).
 */
const STATE_TONE: Readonly<Record<string, PillTone>> = {
  draft: 'idle',
  pending_approval: 'waiting',
  approved: 'ok',
  cancelled: 'bad',
};

/** The word a buyer reads, for a state the server stored. Never the raw enum. */
export function orderStateLabel(state: string): string {
  return labelOf(ORDER_STATES, state);
}

export function orderStateTone(state: string): PillTone {
  return STATE_TONE[state] ?? 'idle';
}

export const ORDER_STATE_OPTIONS = ORDER_STATES;
