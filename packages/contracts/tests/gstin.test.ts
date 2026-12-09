import { describe, expect, it } from 'vitest';
import { raiseClientInvoiceInput } from '../src/api/money.js';
import { createVendorInput, updateVendorInput } from '../src/api/purchase-orders.js';
import { saveCompanyProfileInput } from '../src/api/tenancy.js';
import { gstinCheckCharacter, gstinCheckHolds } from '../src/gstin.js';

// synthetic identifiers only: a PAN-shaped string, and the GSTIN its check character makes of it
const PAN = 'AABCS1234Q';
const GSTIN = '27AABCS1234Q1Z4';

describe('the GSTIN check character (D-05)', () => {
  it('is the published mod-36 character', () => {
    expect(gstinCheckCharacter('27AABCS1234Q1Z')).toBe('4');
    expect(gstinCheckCharacter('29ABCDE1234F1Z')).toBe('W');
    expect(gstinCheckHolds(GSTIN)).toBe(true);
    expect(gstinCheckHolds('27AABCS1234Q1Z5')).toBe(false);
    expect(gstinCheckHolds('not a GSTIN')).toBe(false);
  });
});

function issues(result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[]; message: string }> } }): Array<[string, string]> {
  return (result.error?.issues ?? []).map((i) => [i.path.join('.'), i.message]);
}

describe('a vendor’s GSTIN and PAN (D-05)', () => {
  it('takes a GSTIN typed with spaces or in small letters as the GSTIN it is', () => {
    const parsed = createVendorInput.parse({ name: 'Sahyadri', code: 'SAH', gstin: '27 aabcs 1234 q1z4', pan: 'aabcs 1234q' });
    expect([parsed.gstin, parsed.pan]).toEqual([GSTIN, PAN]);
  });

  it('refuses a wrong check digit, on the GSTIN', () => {
    expect(issues(createVendorInput.safeParse({ name: 'S', code: 'S', gstin: '27AABCS1234Q1Z5' }))).toEqual([['gstin', 'check digit does not match']]);
  });

  it('refuses a malformed GSTIN as not one, and not again for its check digit', () => {
    expect(issues(createVendorInput.safeParse({ name: 'S', code: 'S', gstin: '27AABCS1234' }))).toEqual([['gstin', 'not a valid GSTIN']]);
  });

  it('refuses a PAN the GSTIN was not issued to, naming the PAN it was', () => {
    expect(issues(createVendorInput.safeParse({ name: 'S', code: 'S', gstin: GSTIN, pan: 'ZZZZZ9999Z' }))).toEqual([
      ['pan', 'the GSTIN belongs to PAN AABCS1234Q'],
    ]);
    const edit = { name: 'S', code: 'S', gstin: GSTIN, pan: 'ZZZZZ9999Z', status: 'active', expectedVersion: 1 };
    expect(issues(updateVendorInput.safeParse(edit))).toEqual([['pan', 'the GSTIN belongs to PAN AABCS1234Q']]);
    expect(createVendorInput.safeParse({ name: 'S', code: 'S', gstin: GSTIN, pan: PAN }).success).toBe(true);
  });
});

describe('the firm’s own GSTIN and PAN (D-05)', () => {
  it('holds the same rules, and a blank clears either', () => {
    expect(saveCompanyProfileInput.parse({ expectedVersion: 0, gstin: '27 AABCS 1234 Q1Z4', pan: PAN })).toMatchObject({ gstin: GSTIN, pan: PAN });
    expect(issues(saveCompanyProfileInput.safeParse({ expectedVersion: 0, gstin: '27AABCS1234Q1Z5' }))).toEqual([['gstin', 'check digit does not match']]);
    expect(issues(saveCompanyProfileInput.safeParse({ expectedVersion: 0, gstin: GSTIN, pan: 'ZZZZZ9999Z' }))).toEqual([['pan', 'the GSTIN belongs to PAN AABCS1234Q']]);
    expect(saveCompanyProfileInput.safeParse({ expectedVersion: 0, gstin: '', pan: '' }).success).toBe(true);
  });
});

describe('a tax invoice’s client GSTIN (D-05)', () => {
  const invoice = (clientGstin: string | null) => ({
    projectId: '00000000-0000-4000-8000-000000000001',
    invoiceDate: '2026-11-02',
    expectedOn: '2026-12-02',
    certifiedOn: null,
    description: 'RA bill 1',
    taxableAmount: '100000',
    placeOfSupply: '27',
    clientGstin,
  });

  it('holds the vendor’s rules: its own check character, spaces dropped and capitals made, and none at all is none', () => {
    const typed = raiseClientInvoiceInput.safeParse(invoice(' 27aabcs1234q1z4 '));
    expect(typed.success && typed.data.clientGstin).toBe(GSTIN);
    expect(issues(raiseClientInvoiceInput.safeParse(invoice('27AABCS1234Q1Z5')))).toEqual([['clientGstin', 'check digit does not match']]);
    expect(issues(raiseClientInvoiceInput.safeParse(invoice('27AABCS1234Q1Z')))).toEqual([['clientGstin', 'not a valid GSTIN']]);
    const none = raiseClientInvoiceInput.safeParse(invoice(null));
    expect(none.success && none.data.clientGstin).toBe(null);
  });
});
