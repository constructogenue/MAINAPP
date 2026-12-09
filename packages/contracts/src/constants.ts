/**
 * `@cog/contracts/constants`: the values client code needs, and no zod.
 *
 * The package's main entry loads every schema, and zod with them, at module
 * load: a browser that imported one constant from it downloaded the whole
 * validation library, which it never uses — the server validates every
 * request (later-list item 15). Client components import from here. Nothing in
 * this module, or anything it imports, may import zod; `constants.test.ts`
 * holds it to that.
 */
export { ACTIONS, MODULES } from './authz.js';
export { TERM_OPTIONS, TERM_KEYS, type TermKey } from './terms.js';

/**
 * What a client can say about each kind of thing waiting on them. The server refuses anything else, and the form offers
 * only these, so what is offered and what is accepted cannot drift apart (CF-PRJ-02).
 */
/** The refusal of a decision on a version of an order other than the one there now (RPT-D-3). A screen redraws on it. */
export const ORDER_CHANGED_SINCE_READ = 'This order has changed since you opened it. Read it again before you decide.';

export const CLIENT_DECISIONS_BY_KIND = {
  deliverable: ['approved', 'revision_requested', 'rejected'],
  selection: ['approved', 'alternative_requested', 'rejected'],
  change_order: ['approved', 'rejected'],
} as const;

/**
 * The `requestId` of a refusal no request was made for: there is nothing in any
 * log to correlate it with, so a screen does not offer one to quote.
 */
export const NOT_SENT = 'not-sent';

/**
 * A lead's stage in words — `docs/design/05-sales.html` and `13-decisions.html`
 * ("Words — the label map"). Never the raw enum: `proposal_shared` is a database
 * value, not a sentence a salesperson reads. The screens draw these, and the
 * server writes them on a lead's timeline.
 */
export const LEAD_STAGE_WORDS: Readonly<Record<string, string>> = {
  lead: 'New',
  qualified: 'Qualified',
  proposal_shared: 'Proposal sent',
  negotiation: 'Negotiating',
  won: 'Won',
  unqualified: 'Not a fit',
  rejected: 'Lost',
  merged: 'Merged',
};
