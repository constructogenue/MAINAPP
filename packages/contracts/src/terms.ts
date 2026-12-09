/**
 * The words a firm chooses between (Settings › Terminology), with no zod in
 * this module: the browser reads these through `@cog/contracts/constants`, and
 * a module that builds schemas would bring the validation library with it
 * (later-list item 15). The schema over them is `terminology` in `api/tenancy.ts`.
 */
export const TERM_OPTIONS = {
  boq: ['BOQ', 'Estimate'],
  variation: ['Variation', 'Change order'],
  dailyReport: ['Daily report', 'Site diary'],
  vendor: ['Vendor', 'Supplier'],
} as const;
export type TermKey = keyof typeof TERM_OPTIONS;
export const TERM_KEYS = Object.keys(TERM_OPTIONS) as readonly TermKey[];
