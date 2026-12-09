/**
 * India's registration numbers as a person types them (D-05).
 *
 * A GSTIN is the state code, the holder's PAN, the registration's number in that state, `Z`, and a check character. The
 * check character is GSTN's published one: over the first fourteen characters, weights 1 and 2 alternate from the left,
 * each product is folded base 36 (quotient plus remainder) and summed, and the check is what brings the sum to a multiple
 * of 36. It is the identifier's own arithmetic, not a tax rule: a GSTIN that fails it was mistyped, and nothing filed
 * against it would match the return the vendor files.
 */

const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** The GSTIN's shape: state code, PAN, entity number, `Z`, check character. */
export const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/;

/** A PAN's shape. */
export const PAN_SHAPE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

/** The check character for a GSTIN's first fourteen characters. */
export function gstinCheckCharacter(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const value = ALNUM.indexOf(first14.charAt(i));
    if (value < 0) throw new RangeError(`not a GSTIN character: ${JSON.stringify(first14.charAt(i))}`);
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return ALNUM.charAt((36 - (sum % 36)) % 36);
}

/** True when a GSTIN of the right shape carries its own check character. */
export function gstinCheckHolds(gstin: string): boolean {
  return GSTIN_SHAPE.test(gstin) && gstinCheckCharacter(gstin.slice(0, 14)) === gstin.charAt(14);
}

/** The PAN a GSTIN is issued to: its characters three to twelve. */
export function panOfGstin(gstin: string): string {
  return gstin.slice(2, 12);
}

/**
 * An identifier as it is meant, not as it was typed: spaces dropped (`27 AABCS 1234 Q1Z5`, as it is printed on a certificate),
 * and in capitals. Anything that is not a string is left for the schema to refuse.
 */
export function compactId(value: unknown): unknown {
  return typeof value === 'string' ? value.replace(/\s+/g, '').toUpperCase() : value;
}

/** The sentence for a GSTIN whose PAN part is not the PAN given beside it. */
export function gstinPanDisagree(gstin: string): string {
  return `the GSTIN belongs to PAN ${panOfGstin(gstin)}`;
}
