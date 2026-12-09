import { describe, expect, it } from 'vitest';
import { boqDocument, type BoqDocumentInput } from '../app/(shell)/export/boq-document';

/** Two sections, one of two lines: the figures are the server's, as projects and finance answer them. */
const base: BoqDocumentInput = {
  boq: {
    items: [
      { id: '00000000-0000-4000-8000-000000000001', section: 'Civil', itemNo: '1', description: 'Screed', uom: 'sqm', quantityMicros: '100000000', orderedMicros: '0', remainingMicros: '100000000', rate: '319000', costRate: '110000', amount: '31900000', version: 1, awaitingApproval: false },
      { id: '00000000-0000-4000-8000-000000000002', section: 'Electrical', itemNo: '1', description: '=SUM(A1)', uom: 'm', quantityMicros: '1000000', orderedMicros: '0', remainingMicros: '1000000', rate: '12800000', costRate: null, amount: '12800000', version: 1, awaitingApproval: false },
      { id: '00000000-0000-4000-8000-000000000003', section: 'Electrical', itemNo: '2', description: 'Wiring', uom: 'm', quantityMicros: '1000000', orderedMicros: '0', remainingMicros: '1000000', rate: '11100000', costRate: '245000', amount: '11100000', version: 1, awaitingApproval: false },
    ],
    sections: [
      { section: 'Civil', value: '31900000' },
      { section: 'Electrical', value: '23900000' },
    ],
    totals: { lineCount: 3, value: '55800000', cost: null, margin: null },
  },
  project: { code: 'SDC-01', name: 'Data hall fit-out', clientName: 'Sahyadri Datacentres' },
  firm: { legalName: 'Kaveri Interiors Private Limited' },
  company: { gstin: '29ABCDE1234F1Z5', address: '12 MG Road, Bengaluru 560001', documentFooter: 'Subject to Bengaluru jurisdiction' },
  gst: { status: 'present', on: '2026-11-08', rateBp: 1800, taxable: '55800000', gst: '10044000', total: '65844000', provisional: true },
  day: '2026-11-08',
};

function ok(input: BoqDocumentInput) {
  const result = boqDocument(input);
  if (result.kind !== 'ok') throw new Error(`refused: ${JSON.stringify(result)}`);
  return result;
}

describe('the BOQ as a client document (CF-TST-03)', () => {
  it('heads it with the firm, the project, its reference and client, and the day', () => {
    expect(ok(base).preamble).toEqual([
      ['Kaveri Interiors Private Limited'],
      ['GSTIN', '29ABCDE1234F1Z5'],
      ['Address', '12 MG Road, Bengaluru 560001'],
      [],
      ['Bill of quantities'],
      ['Project', 'Data hall fit-out'],
      ['Reference', 'SDC-01'],
      ['Client', 'Sahyadri Datacentres'],
      ['Dated', '2026-11-08'],
    ]);
  });

  it('prints each line without its cost rate, and each section closes on the server\'s subtotal', () => {
    const doc = ok(base);
    expect(doc.headers).toEqual(['Section', 'Item', 'Description', 'Unit', 'Quantity', 'Rate', 'Amount']);
    expect(doc.rows).toEqual([
      ['Civil', '1', 'Screed', 'sqm', '100', '3,190.00', '3,19,000.00'],
      ['Civil', '', 'Subtotal, Civil', '', '', '', '3,19,000.00'],
      ['Electrical', '1', "'=SUM(A1)", 'm', '1', '1,28,000.00', '1,28,000.00'],
      ['Electrical', '2', 'Wiring', 'm', '1', '1,11,000.00', '1,11,000.00'],
      ['Electrical', '', 'Subtotal, Electrical', '', '', '', '2,39,000.00'],
    ]);
    expect(JSON.stringify(doc)).not.toContain('1,100.00');
    expect(JSON.stringify(doc)).not.toContain('2,450.00');
    // the trail records the BOQ's lines, not its subtotal rows
    expect(doc.count).toBe(3);
  });

  it('closes on the total, finance\'s GST at its rate marked provisional, the grand total in words, and the terms', () => {
    expect(ok(base).footer).toEqual([
      ['', '', 'Total before GST', '', '', '', '5,58,000.00'],
      ['', '', 'GST at 18% (provisional rate)', '', '', '', '1,00,440.00'],
      ['', '', 'Grand total', '', '', '', '6,58,440.00'],
      ['', '', 'In words: Rupees Six Lakh Fifty-Eight Thousand Four Hundred Forty Only'],
      ['', '', 'Draft: provisional rates. A chartered accountant has not yet verified this GST rate.'],
      [],
      ['Terms'],
      ['Rates exclude GST. The GST above is at the rate in force on the date of this document; the tax invoice charges the rate in force when it is issued.'],
      ['Subject to Bengaluru jurisdiction'],
    ]);
  });

  it('a verified rate carries no draft mark', () => {
    const footer = ok({ ...base, gst: { ...base.gst, provisional: false } as BoqDocumentInput['gst'] }).footer ?? [];
    expect(footer[1]).toEqual(['', '', 'GST at 18%', '', '', '', '1,00,440.00']);
    expect(footer.flat().join(' ')).not.toMatch(/provisional/i);
  });

  it('without a GST figure says so in words and is still a document, with no staff-facing reason on it', () => {
    const why = 'no gst_works_contract rate on 2026-11-08. Load the provisional statutory values in Settings › Tax.';
    const doc = ok({ ...base, gst: { status: 'absent', why } });
    expect(doc.footer?.slice(0, 3)).toEqual([
      ['', '', 'Total before GST', '', '', '', '5,58,000.00'],
      ['', '', 'GST', '', '', '', 'charged on the tax invoice, at the rate then in force'],
      ['', '', 'Total before GST, in words: Rupees Five Lakh Fifty-Eight Thousand Only'],
    ]);
    expect(doc.footer?.[3]).toEqual([]);
    expect(doc.footer?.flat()).not.toContain('Grand total');
    // finance's reason is the firm's staff's (Settings › Tax, the draft switch), never the client's
    expect(JSON.stringify(doc)).not.toContain('Settings › Tax');
  });

  it('leaves out what the firm has not recorded, and guards what it has against a formula', () => {
    const doc = ok({ ...base, company: { gstin: null, address: '', documentFooter: '  ' }, project: { ...base.project, clientName: '=HYPERLINK("x")' } });
    expect(doc.preamble?.slice(0, 2)).toEqual([['Kaveri Interiors Private Limited'], []]);
    expect(doc.preamble).toContainEqual(['Client', '\'=HYPERLINK("x")']);
    // a blank footer adds no line: the terms end on the GST sentence
    expect(doc.footer?.at(-1)).toEqual(['Rates exclude GST. The GST above is at the rate in force on the date of this document; the tax invoice charges the rate in force when it is issued.']);
  });

  it('refuses a BOQ whose answer lacks a section\'s subtotal, never a blank money cell', () => {
    const result = boqDocument({ ...base, boq: { ...base.boq, sections: [{ section: 'Civil', value: '31900000' }] } });
    expect(result).toEqual({ kind: 'refused', error: { code: 'CONFLICT', message: 'The BOQ came back without the subtotal of Electrical, so nothing was exported.' } });
  });

  it('refuses GST figured on another total or another day, lines that come back apart, and a total below nothing', () => {
    const refused = (input: BoqDocumentInput) => boqDocument(input);
    expect(refused({ ...base, gst: { ...base.gst, taxable: '55799999' } as BoqDocumentInput['gst'] })).toMatchObject({ kind: 'refused', error: { code: 'CONFLICT' } });
    expect(refused({ ...base, gst: { ...base.gst, on: '2026-11-07' } as BoqDocumentInput['gst'] })).toMatchObject({ kind: 'refused', error: { code: 'CONFLICT' } });
    const [civil, electrical1, electrical2] = base.boq.items;
    if (civil === undefined || electrical1 === undefined || electrical2 === undefined) throw new Error('fixture');
    expect(refused({ ...base, boq: { ...base.boq, items: [electrical1, civil, electrical2] } })).toEqual({
      kind: 'refused',
      error: { code: 'CONFLICT', message: "The BOQ's lines of Electrical came back apart, so nothing was exported." },
    });
    expect(refused({ ...base, boq: { ...base.boq, totals: { ...base.boq.totals, value: '-100' } }, gst: { status: 'absent', why: 'x' } })).toEqual({
      kind: 'refused',
      error: { code: 'CONFLICT', message: 'The BOQ totals less than nothing, so nothing was exported.' },
    });
  });
});
