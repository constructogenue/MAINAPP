import type { Paise } from '@cog/contracts';
import { add, bp, compare, fromWire, mulRate, roundToPaise } from '@cog/money';

/**
 * Whether a bill's split claims more GST than its order's rates allow on its taxable value (RPT-F-7).
 *
 * TDS is computed on the taxable value (CA-08), so a split that moves the claim out of it and into GST takes the
 * deduction with it: taxable 0 and the whole claim as GST paid the vendor with no TDS at all. The bound is the order's
 * own highest line rate, the rate the vendor agreed to charge on anything on this order, so no rate is written here.
 *
 * An order whose lines carry no GST says nothing about the rate: it may be priced inclusive, and refusing its bill on an
 * order that can no longer be edited would stop the payment outright. There the bound is the structural one, GST no more
 * than the taxable value, which no rate in the law exceeds. It still refuses a taxable value of zero; how much tighter
 * it should be is part of CA-23.
 *
 * Only an upper bound. Less GST than the rates give moves value INTO the TDS base and is what an unregistered or
 * composition vendor's invoice shows, so a low or zero GST is not refused.
 *
 * The allowance of one rupee is for an invoice's own rounding, line by line and on its total, not a statutory figure:
 * how far a vendor's invoice may differ from the order is CA-23's question, and this is provisional until it is answered.
 */
const ROUNDING_ALLOWANCE: Paise = fromWire('100');

export function gstExceedsOrderRates(taxable: Paise, gst: Paise, highestRateBp: number): boolean {
  const most = highestRateBp > 0 ? mulRate(taxable, bp(highestRateBp), roundToPaise) : taxable;
  return compare(gst, add(most, ROUNDING_ALLOWANCE)) > 0;
}
