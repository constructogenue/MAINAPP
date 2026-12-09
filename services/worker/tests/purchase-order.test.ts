import { describe, expect, it } from 'vitest';
import { PURCHASE_ORDER_TEMPLATE, issueNote, purchaseOrderRenderRequest } from '../src/domain/purchase-order.js';
import { bindInputs } from '../src/domain/typst-render.js';
import { templateHash } from '../src/infrastructure/typst.js';

const WORDS = { boq: 'BOQ', variation: 'Variation', dailyReport: 'Daily report', vendor: 'Vendor' } as const;

const order = {
  number: 'PO-0007',
  state: 'approved',
  vendorName: 'M/s A&B Interiors',
  vendorGstin: '27ABCFS1234K1Z5',
  vendorAddress: 'Plot 9, Hadapsar Industrial Estate, Pune 411013',
  buyer: {
    name: 'Kaveri Interiors Private Limited',
    gstin: '27AAACK1234F1Z2',
    address: '12 FC Road, Pune 411004',
    terms: 'Subject to Pune jurisdiction',
    signatory: 'Rekha Iyer, Director',
  },
  projectCode: 'KOR-01',
  retentionRateBp: 500,
  createdAt: '2026-09-27',
  taxable: '10000000',
  gst: '1800000',
  gross: '11800000',
  lines: [
    { description: 'Veneer panelling', hsnSac: '4408', uom: 'sqm', quantityMicros: '12500000', unitRate: '800000', amount: '10000000', gst: '1800000' },
  ],
};

describe('what an order that is not issued says of itself (O-02)', () => {
  it('a draft or one waiting for approval is a draft, a cancelled one cancelled, an approved one nothing', () => {
    expect(issueNote('draft')).toBe('DRAFT \u2014 NOT FOR ISSUE');
    expect(issueNote('pending_approval')).toBe('DRAFT \u2014 NOT FOR ISSUE');
    expect(issueNote('cancelled')).toBe('CANCELLED \u2014 NOT FOR ISSUE');
    expect(issueNote('approved')).toBe('');
  });

  it('every render carries it, so a draft and an approved order differ in it and nothing else of theirs', () => {
    expect(purchaseOrderRenderRequest({ ...order, state: 'draft' }, WORDS).data['issue_note']).toBe('DRAFT \u2014 NOT FOR ISSUE');
    expect(purchaseOrderRenderRequest(order, WORDS).data['issue_note']).toBe('');
  });
});

describe('the purchase order template', () => {
  it('its version names these bytes: change the file, bump the version and the hash', async () => {
    expect(await templateHash(PURCHASE_ORDER_TEMPLATE.template)).toBe(PURCHASE_ORDER_TEMPLATE.sha256);
  });

  it('is given the server’s figures, formatted, and computes none', () => {
    const request = purchaseOrderRenderRequest(order, WORDS);
    expect(request.template).toBe('purchase-order');
    expect(request.templateVersion).toBe(PURCHASE_ORDER_TEMPLATE.version);
    expect(request.data).toMatchObject({
      number: 'PO-0007',
      vendor: 'M/s A&B Interiors',
      date: '2026-09-27',
      taxable: '1,00,000.00',
      gst: '18,000.00',
      gross: '1,18,000.00',
      line_count: 1,
      l1_desc: 'Veneer panelling',
      l1_hsn: '4408',
      l1_qty: '12.5 sqm',
      l1_rate: '8,000.00',
      l1_amount: '1,00,000.00',
      l1_gst: '18,000.00',
      term_vendor: 'Vendor',
      // the parties and the terms (O-01)
      buyer: 'Kaveri Interiors Private Limited',
      buyer_gstin: '27AAACK1234F1Z2',
      buyer_address: '12 FC Road, Pune 411004',
      vendor_gstin: '27ABCFS1234K1Z5',
      vendor_address: 'Plot 9, Hadapsar Industrial Estate, Pune 411013',
      project: 'KOR-01',
      retention: '5%',
      terms: 'Subject to Pune jurisdiction',
      // who signs for the firm, above "Authorised signatory" (N-17-DOC)
      buyer_signatory: 'Rekha Iyer, Director',
    });
  });

  it('binds every key for every order, empty where there is nothing to say, so a draft and an approved order carry the same keys', () => {
    const bare = purchaseOrderRenderRequest(
      { ...order, state: 'draft', vendorGstin: null, vendorAddress: null, buyer: { name: 'Kaveri Interiors Private Limited', gstin: null, address: '', terms: '', signatory: '' }, projectCode: null, retentionRateBp: null, lines: [{ ...order.lines[0]!, uom: null }] },
      WORDS,
    );
    expect(Object.keys(bare.data).sort()).toEqual(Object.keys(purchaseOrderRenderRequest(order, WORDS).data).sort());
    expect(bare.data).toMatchObject({ vendor_gstin: '', vendor_address: '', buyer_gstin: '', buyer_address: '', project: '', retention: '', terms: '', l1_qty: '12.5', buyer_signatory: '' });
  });

  it('binds: every key passes the key check, and markup in a value is escaped', () => {
    const bound = bindInputs(purchaseOrderRenderRequest(order, WORDS));
    expect(bound['vendor']).toBe('M/s A\\&B Interiors');
  });
});
