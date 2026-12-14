import { describe, expect, it } from 'vitest';
import { evaluatePoGrnMatch, isValidGstin, validateInvoiceArithmetic } from '../src/domain/invoice-match.js';

describe('Invoice OCR & 2/3-Way PO/GRN Matching', () => {
  it('validates Indian GSTIN format', () => {
    expect(isValidGstin('09AAACP1234A1Z5')).toBe(true);
    expect(isValidGstin('INVALID-GSTIN')).toBe(false);
    expect(isValidGstin('')).toBe(false);
  });

  it('flags mixed IGST+CGST and arithmetic mismatch', () => {
    const flags = validateInvoiceArithmetic({
      taxablePaise: 100000n,
      cgstPaise: 9000n,
      sgstPaise: 0n,
      igstPaise: 18000n,
      additionalPaise: 0n,
      roundOffPaise: 0n,
      totalPaise: 118000n,
    });
    expect(flags).toContain('MIXED_IGST_AND_CGST_SGST');
    expect(flags).toContain('TOTAL_ARITHMETIC_MISMATCH');
  });

  it('evaluates 3-way match against PO balance and GRN value', () => {
    const ok = evaluatePoGrnMatch({
      invoiceTotalPaise: 118000n,
      poTotalPaise: 200000n,
      alreadyBilledPaise: 50000n,
      grnReceivedPaise: 120000n,
      matchMode: 'three_way',
      isDuplicate: false,
      vendorGstinValid: true,
      arithmeticFlags: [],
    });
    expect(ok.matchStatus).toBe('matched');

    const overGrn = evaluatePoGrnMatch({
      invoiceTotalPaise: 150000n,
      poTotalPaise: 200000n,
      alreadyBilledPaise: 0n,
      grnReceivedPaise: 100000n,
      matchMode: 'three_way',
      isDuplicate: false,
      vendorGstinValid: true,
      arithmeticFlags: [],
    });
    expect(overGrn.matchStatus).toBe('variance');
    expect(overGrn.flags).toContain('EXCEEDS_GRN_VALUE');
  });
});
