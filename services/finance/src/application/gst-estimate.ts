import type { GstEstimateResponse } from '@cog/contracts';
import { ZERO, compare, fromWire, toWire } from '@cog/money';
import { estimateGst } from '../domain/gst.js';
import { ProvisionalOutputRefused, assertStatutoryOutputAllowed, type Environment } from '../domain/go-live-gate.js';
import { RateLookupError, noRateAdvice, rateOn } from '../domain/rate-table.js';
import { RATE_KEYS } from '../domain/statutory-catalogue.js';
import { loadPaymentRules } from './payments.js';
import type { TxLike } from './tax-rates.js';

/**
 * GST on an estimate's pre-GST total, at the works-contract rate in force on `on` (CF-TST-03): the rate the firm's tax
 * invoice charges (`gst_works_contract`, CA-06, CA-16), so the estimate states the same rate as the invoice that follows it.
 * Not always the same figure: an intra-state invoice keeps CGST and SGST to the paise each at half the rate, and rounds its
 * total to the rupee (Sec 170), where this is one figure at the full rate, unrounded.
 *
 * Behind the go-live gate like every statutory output (ADR-0014): from a provisional rate it is produced only as a draft,
 * and marked so. A rate that is not loaded for the day, or a provisional one the gate refuses, answers absent with the
 * reason rather than failing: a document then states GST in words, and never prints a figure no one may rely on.
 *
 * Takes and answers the wire form, as every statement here does, so the composition root holds no money type.
 */
export async function gstEstimateFor(tx: TxLike, taxableWire: string, on: string, environment: Environment): Promise<GstEstimateResponse> {
  const taxable = fromWire(taxableWire);
  // the host refuses one on the field; a caller that did not is a fault, not a figure
  if (compare(taxable, ZERO) < 0) throw new RangeError('an estimate’s pre-GST total is never below nothing');
  const { rates } = await loadPaymentRules(tx);
  let row;
  try {
    row = rateOn(rates, RATE_KEYS.gstWorksContract, on);
  } catch (error) {
    if (error instanceof RateLookupError) {
      const advice = noRateAdvice(rates.filter((r) => r.key === RATE_KEYS.gstWorksContract), on, 'Load the provisional statutory values in Settings › Tax.');
      return { status: 'absent', why: `${error.message}. ${advice}` };
    }
    throw error;
  }
  let provisional: boolean;
  try {
    ({ provisional } = assertStatutoryOutputAllowed('gst_estimate', [{ key: row.key, status: row.status, questionRef: row.questionRef }], environment));
  } catch (error) {
    if (error instanceof ProvisionalOutputRefused) return { status: 'absent', why: error.message };
    throw error;
  }
  const { gst, total } = estimateGst(taxable, row.rate);
  return { status: 'present', on, rateBp: row.rate, taxable: toWire(taxable), gst: toWire(gst), total: toWire(total), provisional };
}
