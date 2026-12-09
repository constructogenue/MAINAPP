import { describe, expect, it } from 'vitest';
import { TAX_INVOICE_TEMPLATE, taxInvoiceRenderRequest, type TaxInvoiceForRender } from '../src/domain/tax-invoice.js';
import { bindInputs } from '../src/domain/typst-render.js';
import { templateHash } from '../src/infrastructure/typst.js';

const invoice: TaxInvoiceForRender = {
  number: 'INV/2026-27/0002',
  invoiceDate: '2026-11-08',
  projectCode: 'SUK-01',
  clientName: 'Sukhada Clinics & Co',
  clientGstin: '27SUKCS3317S1Z0',
  clientAddress: 'Plot 4, Baner, Pune 411045',
  placeOfSupply: '27',
  supplyType: 'intra_state',
  description: 'Running bill 3',
  taxable: '741825000',
  headRatesBp: { cgst: 900, sgst: 900, igst: 0 },
  cgst: '66764250',
  sgst: '66764250',
  igst: '0',
  roundOff: '0',
  total: '875353500',
  provisional: true,
  state: 'issued',
  cancelReason: null,
  supplier: { name: 'Samarachana Fitouts Private Limited', address: '12 FC Road, Pune 411004', gstin: '27AAACS1234F1Z2', signatory: 'Rekha Iyer, Director' },
};

describe('the tax invoice template (O-03)', () => {
  it('its version names these bytes: change the file, bump the version and the hash', async () => {
    expect(await templateHash(TAX_INVOICE_TEMPLATE.template)).toBe(TAX_INVOICE_TEMPLATE.sha256);
  });

  it('is given the invoice as issued, formatted, and computes nothing', () => {
    const request = taxInvoiceRenderRequest(invoice);
    expect(request.template).toBe('tax-invoice');
    expect(request.templateVersion).toBe(TAX_INVOICE_TEMPLATE.version);
    expect(request.data).toEqual({
      number: 'INV/2026-27/0002',
      date: '2026-11-08',
      project: 'SUK-01',
      supplier: 'Samarachana Fitouts Private Limited',
      supplier_address: '12 FC Road, Pune 411004',
      supplier_gstin: '27AAACS1234F1Z2',
      // who signed for the supplier as issued, above "Authorised signatory" (N-17-DOC)
      supplier_signatory: 'Rekha Iyer, Director',
      recipient: 'Sukhada Clinics & Co',
      recipient_address: 'Plot 4, Baner, Pune 411045',
      recipient_gstin: '27SUKCS3317S1Z0',
      place_of_supply: '27',
      supply: 'within the state',
      description: 'Running bill 3',
      taxable: '74,18,250.00',
      cgst_rate: '9%',
      sgst_rate: '9%',
      igst_rate: '0%',
      cgst: '6,67,642.50',
      sgst: '6,67,642.50',
      igst: '0.00',
      round_off: '0.00',
      total: '87,53,535.00',
      total_words: 'Rupees Eighty-Seven Lakh Fifty-Three Thousand Five Hundred Thirty-Five Only',
      provisional: 'These figures were computed at a rate a chartered accountant has not yet verified.',
      cancelled: '',
    });
  });

  it('binds every key for every invoice, empty where there is nothing to say, and marks a cancelled one', () => {
    const bare = taxInvoiceRenderRequest({ ...invoice, clientGstin: null, clientAddress: null, provisional: false, state: 'cancelled', cancelReason: 'Raised on the wrong project', supplier: { ...invoice.supplier, gstin: null, signatory: null } });
    expect(Object.keys(bare.data).sort()).toEqual(Object.keys(taxInvoiceRenderRequest(invoice).data).sort());
    expect(bare.data).toMatchObject({ recipient_gstin: '', recipient_address: '', supplier_gstin: '', supplier_signatory: '', provisional: '', cancelled: 'Raised on the wrong project' });
  });

  it('binds: every key passes the key check, and markup in a value is escaped', () => {
    expect(bindInputs(taxInvoiceRenderRequest(invoice))['recipient']).toBe('Sukhada Clinics \\& Co');
  });
});
