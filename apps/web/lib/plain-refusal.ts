import { MoneyInputError } from '@cog/money';

/**
 * A typed figure the parser refused, in the screen's words (D-16). `packages/money` words its refusal with the field name it
 * was handed and a machine-picked count ("has more precision than this field holds (0 decimal places)"). Handed the screen's
 * own label it names the field as the screen does; this says the count as a person would, for the fields listed in `plain`.
 * Any other refusal, and any field not listed, is the parser's own sentence unchanged. A whole-number field says the form it takes
 * and not what was typed (pinned so by the suite); a rupee field also says what was typed, so the refusal still tells which
 * figure was too fine.
 *
 * `example`, when a field has one, is written the way the field is typed. `percent` marks a field of two decimal places that
 * is not money ("Site overhead (%)"): it is told the places it holds, never "rupees and paise".
 */
export function plainRefusal(
  error: MoneyInputError,
  plain: Readonly<Record<string, { readonly example?: string; readonly percent?: true }>>,
): string {
  // the parser's reason for a minus starts with the thing itself ("Quantity: a quantity must not be negative"): the field
  // already names it, so it is said once
  const below = /^(.+): a (?:quantity|rate) must not be negative$/.exec(error.message)?.[1];
  if (below !== undefined && Object.hasOwn(plain, below)) return `${below} cannot be negative`;
  // a text with no number at the front ("about 12500") is told how a number is typed; one that begins with a number and goes
  // on ("12.5 sqft") is said not to be one, for what it is: a figure with something after it, and how to type it, with this
  // field's own example in place of the parser's (D-04: the parser says how to type an amount or a quantity)
  const words = /^(.+): "(.*)" is not a number(?:\. .+)?$/.exec(error.message);
  const named = words?.[1];
  const said = words?.[2];
  if (named !== undefined && said !== undefined && Object.hasOwn(plain, named)) {
    const hint = plain[named]?.example;
    if (hint !== undefined) {
      return /^[\s₹+-]*\d/.test(said) ? `${named}: "${said}" is not a number. Type it in figures, like ${hint}` : `${named}: type a number, like ${hint}`;
    }
  }
  const match = /^(.+): "(.*)" has more precision than this field holds \((\d+) decimal places\)$/.exec(error.message);
  const label = match?.[1];
  const typed = match?.[2];
  const places = match?.[3];
  if (label === undefined || typed === undefined || places === undefined || !Object.hasOwn(plain, label)) return error.message;
  const example = plain[label]?.example;
  const like = example === undefined ? '' : `, like ${example}`;
  if (places === '0') return `${label} is a whole number${like}`;
  if (places === '2' && plain[label]?.percent !== true) return `${label}: "${typed}" has more precision than this field holds: rupees and paise${like}`;
  return `${label}: "${typed}" has more precision than this field holds: at most ${places} decimal places${like}.`;
}
