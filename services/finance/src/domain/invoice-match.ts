export interface ArithmeticInput {
  readonly taxablePaise: bigint;
  readonly cgstPaise: bigint;
  readonly sgstPaise: bigint;
  readonly igstPaise: bigint;
  readonly additionalPaise: bigint;
  readonly roundOffPaise: bigint;
  readonly totalPaise: bigint;
}

export interface MatchInput {
  readonly invoiceTotalPaise: bigint;
  readonly poTotalPaise: bigint | null;
  readonly alreadyBilledPaise: bigint;
  readonly grnReceivedPaise: bigint | null;
  readonly matchMode: 'two_way' | 'three_way';
  readonly isDuplicate: boolean;
  readonly vendorGstinValid: boolean;
  readonly arithmeticFlags: readonly string[];
}

export function isValidGstin(gstin: string): boolean {
  const cleaned = gstin.trim().toUpperCase();
  if (!cleaned) return false;
  return /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(cleaned);
}

export function validateInvoiceArithmetic(input: ArithmeticInput): string[] {
  const flags: string[] = [];
  if (input.igstPaise > 0n && (input.cgstPaise > 0n || input.sgstPaise > 0n)) {
    flags.push('MIXED_IGST_AND_CGST_SGST');
  }
  const computed =
    input.taxablePaise +
    input.cgstPaise +
    input.sgstPaise +
    input.igstPaise +
    input.additionalPaise +
    input.roundOffPaise;
  const diff = computed > input.totalPaise ? computed - input.totalPaise : input.totalPaise - computed;
  if (diff > 100n) {
    flags.push('TOTAL_ARITHMETIC_MISMATCH');
  }
  if (input.totalPaise <= 0n) {
    flags.push('NON_POSITIVE_TOTAL');
  }
  return flags;
}

export function evaluatePoGrnMatch(input: MatchInput): {
  matchStatus: 'matched' | 'variance' | 'duplicate' | 'needs_review';
  flags: string[];
} {
  const flags: string[] = [...input.arithmeticFlags];
  if (!input.vendorGstinValid) flags.push('INVALID_OR_MISSING_GSTIN');
  if (input.isDuplicate) {
    flags.push('DUPLICATE_INVOICE_NUMBER');
    return { matchStatus: 'duplicate', flags };
  }
  if (input.poTotalPaise === null) {
    flags.push('NO_PO_LINKED');
    return { matchStatus: 'needs_review', flags };
  }

  const remainingPo = input.poTotalPaise - input.alreadyBilledPaise;
  if (input.invoiceTotalPaise > remainingPo + 100n) {
    flags.push('EXCEEDS_PO_BALANCE');
  }
  if (input.matchMode === 'three_way') {
    if (input.grnReceivedPaise === null) {
      flags.push('NO_GRN_RECORDED');
    } else if (input.invoiceTotalPaise > input.grnReceivedPaise + 100n) {
      flags.push('EXCEEDS_GRN_VALUE');
    }
  }

  if (flags.some((f) => f === 'EXCEEDS_PO_BALANCE' || f === 'EXCEEDS_GRN_VALUE' || f === 'TOTAL_ARITHMETIC_MISMATCH')) {
    return { matchStatus: 'variance', flags };
  }
  if (flags.length > 0) {
    return { matchStatus: 'needs_review', flags };
  }
  return { matchStatus: 'matched', flags };
}
