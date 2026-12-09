import type { Form26QResponse } from '@cog/contracts';
import { formatBasisPoints } from '@cog/money';
import { rupees, text, type ExportResult } from '../../../lib/export';

/** The 26Q file's lines: the statement's columns, the rate as the screen's percentage, and its rates' provenance. */
export const FORM_26Q_HEADERS = [
  'Voucher',
  'Deductee',
  'PAN',
  'Section',
  'Nature of payment',
  'Paid on',
  'Amount paid',
  'Rate',
  'Rates',
  'Tax deducted',
  'Remark',
] as const;

/**
 * The quarter's 26Q as a document (O-05): above its lines, the draft mark while a rate behind it is provisional (ADR-0014),
 * the deductor and its TAN, the quarter, its period to its last day, the day it is due, and its totals, every one the
 * server's. Each line's rate is the screen's percentage, never a figure worked out here, and each line says whether the
 * rates behind the statement are provisional, as the payments and client-invoice exports say it (`Rates`). A nil line too:
 * it rests on the same rules (below the threshold, Y, or a transporter's declaration, T), as the screen now marks it.
 *
 * What `provisional` covers is the rates and thresholds the statement used. The 26Q's other particulars (its due date,
 * nature and remark codes, CA-19) are provisional too, and the flag does not see them: docs/BACKLOG.md.
 */
export function form26qDocument(s: Extract<Form26QResponse, { status: 'present' }>): ExportResult {
  const rates = s.provisional ? 'provisional' : 'verified';
  return {
    kind: 'ok',
    headers: [...FORM_26Q_HEADERS],
    preamble: [
      ...(s.provisional ? [['Draft: provisional rates', 'These lines were computed at rates a chartered accountant has not yet verified.']] : []),
      ['Form 26Q'],
      ['Deductor', text(s.deductor)],
      ['TAN', text(s.tan)],
      ['Quarter', s.quarter],
      ['Period', s.from, s.through],
      ['Due by', s.dueOn],
      ['Amount paid', rupees(s.totalPaid)],
      ['Tax deducted', rupees(s.totalTds)],
    ],
    rows: s.rows.map((r) => [
      text(r.paymentNumber),
      text(r.deducteeName),
      r.pan,
      r.section,
      r.natureCode ?? '',
      r.paidOn,
      rupees(r.amountPaid),
      r.tdsRateBp === null ? 'nil' : formatBasisPoints(r.tdsRateBp),
      rates,
      rupees(r.tdsAmount),
      r.remark ?? '',
    ]),
  };
}
