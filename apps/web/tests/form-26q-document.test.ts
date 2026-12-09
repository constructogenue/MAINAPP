import { describe, expect, it } from 'vitest';
import { form26qDocument } from '../app/(shell)/export/form-26q-document';

type Present = Parameters<typeof form26qDocument>[0];

/** A quarter's statement as finance answers it: a 194C line at 2%, and one below the threshold with nothing deducted. */
const base: Present = {
  status: 'present',
  quarter: '2026-27-Q2',
  previous: '2026-27-Q1',
  next: '2026-27-Q3',
  from: '2026-07-01',
  to: '2026-10-01',
  through: '2026-09-30',
  dueOn: '2026-10-31',
  tan: 'BLRS12345A',
  deductor: 'Kaveri Interiors Private Limited',
  rows: [
    { paymentNumber: 'PAY-0001', deducteeName: 'Sahyadri Fabricators', pan: 'ABCFS1234K', section: '194C', natureCode: '94C', paidOn: '2026-08-14', amountPaid: '5000000', tdsRateBp: 200, tdsAmount: '100000', remark: null },
    { paymentNumber: 'PAY-0002', deducteeName: '=Kaveri Supplies', pan: 'PANNOTAVBL', section: '194C', natureCode: '94C', paidOn: '2026-09-02', amountPaid: '3000000', tdsRateBp: null, tdsAmount: '0', remark: 'Y' },
  ],
  totalPaid: '8000000',
  totalTds: '100000',
  provisional: true,
};

function ok(s: Present) {
  const doc = form26qDocument(s);
  if (doc.kind !== 'ok') throw new Error(`refused: ${JSON.stringify(doc)}`);
  return doc;
}

describe('the 26Q as a document (O-05)', () => {
  it('heads a provisional statement with the draft mark, the deductor, its TAN, the quarter to its last day, and its totals', () => {
    expect(ok(base).preamble).toEqual([
      ['Draft: provisional rates', 'These lines were computed at rates a chartered accountant has not yet verified.'],
      ['Form 26Q'],
      ['Deductor', 'Kaveri Interiors Private Limited'],
      ['TAN', 'BLRS12345A'],
      ['Quarter', '2026-27-Q2'],
      ['Period', '2026-07-01', '2026-09-30'],
      ['Due by', '2026-10-31'],
      ['Amount paid', '80,000.00'],
      ['Tax deducted', '1,000.00'],
    ]);
  });

  it('prints each line with its rate as a percentage, nil for none, and the rates marked provisional on every line', () => {
    const doc = ok(base);
    expect(doc.headers).toEqual(['Voucher', 'Deductee', 'PAN', 'Section', 'Nature of payment', 'Paid on', 'Amount paid', 'Rate', 'Rates', 'Tax deducted', 'Remark']);
    expect(doc.rows).toEqual([
      ['PAY-0001', 'Sahyadri Fabricators', 'ABCFS1234K', '194C', '94C', '2026-08-14', '50,000.00', '2%', 'provisional', '1,000.00', ''],
      ['PAY-0002', "'=Kaveri Supplies", 'PANNOTAVBL', '194C', '94C', '2026-09-02', '30,000.00', 'nil', 'provisional', '0.00', 'Y'],
    ]);
  });

  it('guards the deductor and the TAN against a formula, as every cell of the firm’s text', () => {
    const doc = ok({ ...base, deductor: '=Kaveri', tan: '@BLRS12345A' });
    expect(doc.preamble).toContainEqual(['Deductor', "'=Kaveri"]);
    expect(doc.preamble).toContainEqual(['TAN', "'@BLRS12345A"]);
  });

  it('a statement on verified rates carries no draft mark, and says verified on every line', () => {
    const doc = ok({ ...base, provisional: false });
    expect(doc.preamble?.[0]).toEqual(['Form 26Q']);
    expect(JSON.stringify(doc)).not.toMatch(/provisional/i);
    expect(doc.rows.map((r) => r[8])).toEqual(['verified', 'verified']);
  });
});
