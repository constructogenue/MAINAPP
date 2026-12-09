/**
 * What D-04's fix reads, of the forms a figure is commonly written in (`packages/money/src/input.ts`): a figure that says
 * only that it is rupees, `Rs.`, `Rs` or `INR` before it, `/-` or `₹` with it, is read as that figure; a word or a unit with
 * it (`2.5 lakh`, `12.5 sqft`) is refused, with how to type the figure, and nothing is stored.
 */
export function readAsFigure(typed: string): boolean {
  return !/[a-z]/i.test(typed.replace(/^\s*[+-]?\s*(?:rs\.?|inr)\s*(?=[\d.,])/i, ''));
}

/**
 * How a refusal of a word or a unit says to type the figure: the parser's own ("Type the amount in figures, for example
 * 2,50,000.00", `packages/money/src/input.ts`), or a form's that gives the field an example of its own ("Type it in figures,
 * like 4500.13", `apps/web/lib/plain-refusal.ts`).
 */
export const SAYS_HOW_TO_TYPE = /Type (?:the [a-z]+|it) in figures, (?:for example|like) [₹\d]/;
