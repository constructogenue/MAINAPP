/**
 * Parsing what a person typed — the counterpart of `format.ts`.
 *
 * A form collects rupees, a quantity like `12.375`, a percentage. Every one of
 * those has to become an exact integer before it can be sent, and every obvious
 * way to do it in a browser is wrong:
 *
 *   - `Number("1234.56") * 100` is `123455.99999999999`.
 *   - `parseInt("12.375")` is `12`, silently.
 *   - `parseFloat("1,23,456")` is `1`, silently.
 *
 * So the conversion lives here, in the module that owns exactness, and
 * `eslint.config.mjs` bans `Number`, `parseInt` and `parseFloat` outright under
 * `apps/`. Every function below works on the digit STRING and throws on
 * anything it cannot represent exactly — the legacy `money()` guard returns
 * `Number(value) || 0`, which turns a typo into a silent zero, and in a
 * statutory system that must throw (ADR-0012).
 *
 * These are inputs, not amounts: nothing here rounds, so nothing here needs a
 * statutory boundary. A value with more precision than the field holds is
 * refused rather than rounded, because rounding a person's input without
 * telling them is how ₹1,234.567 becomes a figure nobody typed.
 */

export class MoneyInputError extends Error {
  override readonly name = 'MoneyInputError';
}

const MAX_PAISE = 9223372036854775807n;
const MAX_QUANTITY_WHOLE = 9_223_372_036_853n;

// Where a comma can be. Indian grouping (`12,345`, `1,23,456`), or thousands with at least two groups (`1,234,567`). No group
// starts a number with a zero: `0,250` is a quarter. `245,375` is neither: it is how a person who writes a decimal comma writes
// 245.375, and the one reading of a typed number a wrong guess turns a thousand times over. With a decimal point beside it
// (`245,375.50`) it can only be a thousands comma, from a spreadsheet.
const INDIAN_GROUPING = /^[1-9]\d?(?:,\d{2})*,\d{3}$/;
const THOUSANDS_GROUPING = /^[1-9]\d{0,2}(?:,\d{3}){2,}$/;
const ONE_THOUSANDS_GROUP = /^[1-9]\d{2},\d{3}$/;

/**
 * How a kind of figure may be decorated, and what its refusal says (D-04).
 *
 * `rupees`: an amount is written `Rs. 5,000`, `INR 5000` or `5,000/-` as often as `₹5,000`, and each says nothing but that
 * it is rupees, so each is read as the figure it decorates. `percent`: a rate is written `18%`. Words are not read: `2.5
 * lakh` is plain to a person, but `2.5 L` is as often litres, and a parser that reads some words and not others is one
 * nobody can predict. They are refused, with what to type instead (`hint`).
 */
interface Typed {
  readonly decor?: 'rupees' | 'percent';
  /** Said after "is not a number": how to type this kind of figure, with an example in figures. */
  readonly hint?: string;
}

const AMOUNT: Typed = { decor: 'rupees', hint: 'Type the amount in figures, for example 2,50,000.00' };
const QUANTITY: Typed = { hint: 'Type the quantity in figures, for example 12.5' };
const PERCENT: Typed = { decor: 'percent' };

/** Split a typed decimal into sign, whole digits and fraction digits. */
function decompose(
  text: string,
  field: string,
  maxFractionDigits: number,
  typed: Typed = {},
): { negative: boolean; whole: string; fraction: string } {
  if (typeof text !== 'string') {
    throw new MoneyInputError(`${field}: expected the typed text, got ${typeof text}`);
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new MoneyInputError(`${field}: nothing was entered`);

  // Separators a person types are removed; a separator in the WIRE form is
  // rejected by `format.ts`. The two directions are deliberately asymmetric —
  // this side is human input, that side is a canonical value.
  //
  // A PASTED CURRENCY SYMBOL IS IN THAT CATEGORY, and leaving it out cost a
  // feature: the approval-chain editor prefilled a ceiling with
  // `formatIndianRupees`, so a chain that had a ceiling set could not be saved
  // again — `"₹1,80,000.00" is not a number`. Rupees arrive decorated from a
  // spreadsheet, a bank statement and our own display formatter, and the sign
  // goes OUTSIDE the symbol (`-₹50.00`), so the sign is preserved across the
  // strip rather than being stripped with it.
  //
  // The symbol is removed only WHERE ONE CAN ACTUALLY APPEAR — before the
  // digits, after an optional sign, or trailing — together with any space that
  // came with it, `\s` covering the non-breaking (U+00A0) and narrow
  // non-breaking (U+202F) spaces a paste brings along. Stripping whitespace
  // everywhere instead would quietly accept `"1 2 3"` as a hundred and
  // twenty-three, and this parser exists to refuse what it cannot represent.
  const unsymboled = undecorated(
    trimmed.replace(/^([+-]?)\s*\u20B9\s*/, '$1').replace(/\s*\u20B9\s*$/, ''),
    typed.decor,
  );
  // A comma goes where grouping puts one, and nowhere else (D-01). Deleting it wherever it sat read `12,5` as 125 and
  // `2500,50` as 250050: a decimal comma multiplied a quantity by ten and an amount by a hundred, with no message.
  const [typedWhole = '', ...typedFraction] = unsymboled.replace(/^[+-]/, '').split('.');
  // Only among digits: `50,000/-` is not a number for another reason, and the sentence below says so.
  const onlyDigits = /^[\d,]*$/.test(typedWhole) && /^[\d,]*$/.test(typedFraction.join(''));
  const groupingHolds =
    !typedWhole.includes(',') ||
    INDIAN_GROUPING.test(typedWhole) ||
    THOUSANDS_GROUPING.test(typedWhole) ||
    (typedFraction.length > 0 && ONE_THOUSANDS_GROUP.test(typedWhole));
  if (onlyDigits && (!groupingHolds || typedFraction.join('').includes(','))) {
    throw new MoneyInputError(`${field}: use a point for decimals`);
  }
  const cleaned = unsymboled.replace(/,/g, '').replace(/^\+/, '');
  const notANumber = `${field}: "${trimmed}" is not a number${typed.hint === undefined ? '' : `. ${typed.hint}`}`;
  const match = /^(-?)(\d*)(?:\.(\d*))?$/.exec(cleaned);
  if (match === null) {
    throw new MoneyInputError(notANumber);
  }
  const negative = match[1] === '-';
  const whole = match[2] ?? '';
  const fraction = match[3] ?? '';
  if (whole.length === 0 && fraction.length === 0) {
    throw new MoneyInputError(notANumber);
  }
  if (fraction.length > maxFractionDigits) {
    throw new MoneyInputError(
      `${field}: "${trimmed}" has more precision than this field holds ` +
        `(${String(maxFractionDigits)} decimal places)`,
    );
  }
  return { negative, whole, fraction };
}

/**
 * The figure without what says only its kind (`Typed.decor`): for rupees `Rs.`, `Rs` or `INR` before it (after a sign, as
 * the ₹ is) and `/-` after it; for a percentage one `%` after it. Anchored, as the ₹ is, so a decoration is taken only where
 * one is written, and `Rs` is taken only before a figure: `Rsx5` is not an amount.
 */
function undecorated(text: string, decor: Typed['decor']): string {
  if (decor === 'rupees') {
    return text.replace(/^([+-]?)\s*(?:rs\.?|inr)\s*(?=[\d.,])/i, '$1').replace(/\s*\/-$/, '');
  }
  if (decor === 'percent') return text.replace(/\s*%$/, '');
  return text;
}

/** Strip a leading run of zeros without turning "0" into "". */
function canonical(digits: string): string {
  const stripped = digits.replace(/^0+/, '');
  return stripped.length === 0 ? '0' : stripped;
}

/**
 * Rupees as typed → the canonical wire string of paise.
 *
 * `"1,23,456.78"` → `"12345678"`. `"50"` → `"5000"`. `"-12.5"` → `"-1250"`.
 *
 * The ×100 is a decimal shift on a string, which is why this function is in
 * this package: multiplying money is a `packages/money` operation whatever the
 * multiplier, and doing it as `value * 100` in a form handler is both a lint
 * violation and a float.
 */
export function parseRupeesToWire(text: string, field = 'amount'): string {
  const { negative, whole, fraction } = decompose(text, field, 2, AMOUNT);
  const paise = `${canonical(whole)}${fraction.padEnd(2, '0')}`;
  const value = canonical(paise);
  // what a bigint column holds: past it Postgres raises, and that reached the person as a 500 (CF-RG-28)
  if (BigInt(value) > MAX_PAISE) throw new MoneyInputError(`${field}: "${text.trim()}" is too large an amount`);
  return negative && value !== '0' ? `-${value}` : value;
}

/**
 * A measured quantity as typed → the exact whole/millionths pair the API takes.
 *
 * `"12.375"` → `{ quantityWhole: 12, quantityMillionths: 375_000 }`.
 *
 * Six decimal places, because that is what the column stores. A seventh is
 * refused rather than truncated: a quantity that silently loses a digit reaches
 * every figure derived from it.
 */
export function parseQuantityToParts(
  text: string,
  field = 'quantity',
): { quantityWhole: number; quantityMillionths: number } {
  const { negative, whole, fraction } = decompose(text, field, 6, QUANTITY);
  if (negative) throw new MoneyInputError(`${field}: a quantity must not be negative`);
  const wholeDigits = canonical(whole);
  // it is stored in millionths, in a bigint (CF-RG-28)
  if (BigInt(wholeDigits) > MAX_QUANTITY_WHOLE) {
    throw new MoneyInputError(`${field}: "${text}" is too large to be a quantity`);
  }
  return {
    // Both are exact: the whole part is bounded above and the fraction is at
    // most six digits, so neither goes near Number.MAX_SAFE_INTEGER.
    quantityWhole: digitsToInt(wholeDigits, field),
    quantityMillionths: digitsToInt(canonical(fraction.padEnd(6, '0')), field),
  };
}

/**
 * A whole number as typed — a count, a head count, a page size.
 *
 * Refuses a decimal rather than truncating it, which is the difference between
 * this and `parseInt("12.9")`.
 */
export function parseWholeNumber(text: string, field = 'value'): number {
  const { negative, whole, fraction } = decompose(text, field, 0);
  if (fraction.length > 0) throw new MoneyInputError(`${field}: must be a whole number`);
  const value = digitsToInt(canonical(whole), field);
  return negative ? -value : value;
}

/**
 * A whole-number percentage as typed — a probability, say. `"50"` and `"50%"` → `50`. A decimal is refused, as
 * `parseWholeNumber` refuses it; the one `%` after the figure is all that is read beyond it (D-04).
 */
export function parseWholePercent(text: string, field = 'value'): number {
  const { negative, whole, fraction } = decompose(text, field, 0, PERCENT);
  if (fraction.length > 0) throw new MoneyInputError(`${field}: must be a whole number`);
  const value = digitsToInt(canonical(whole), field);
  return negative ? -value : value;
}

/**
 * A percentage as typed → basis points. `"18"` → `1800`, `"0.1"` → `10`.
 *
 * The everyday rates are exact here: GST 18% = 1800 bp, TDS 194Q 0.1% = 10 bp,
 * the 194C lower rate 0.75% = 75 bp. A rate needing more precision than two
 * decimals — the Sec 195 composite 10.608% — is refused rather than rounded,
 * because such a rate is not an integer number of basis points and belongs in
 * an exact `Ratio`, decided server-side.
 */
export function parsePercentToBasisPoints(text: string, field = 'rate'): number {
  const { negative, whole, fraction } = decompose(text, field, 2, PERCENT);
  if (negative) throw new MoneyInputError(`${field}: a rate must not be negative`);
  return digitsToInt(canonical(`${canonical(whole)}${fraction.padEnd(2, '0')}`), field);
}

/**
 * Digits → a safe integer, without `Number` or `parseInt`.
 *
 * `BigInt` parses the digit string exactly and the bound is checked before the
 * conversion to `number`, so a value too large to represent is an error rather
 * than a rounded approximation. `Number(9007199254740993n)` is
 * `9007199254740992` and reports no problem at all.
 */
function digitsToInt(digits: string, field: string): number {
  const value = BigInt(digits);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new MoneyInputError(`${field}: "${digits}" is too large to send exactly`);
  }
  return Number(value);
}
