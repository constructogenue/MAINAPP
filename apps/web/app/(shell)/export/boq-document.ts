import type { BoqResponse, GstEstimateResponse } from '@cog/contracts';
import { formatBasisPoints, rupeesInWords } from '@cog/money';
import { quantity, rupees, text, type ExportResult } from '../../../lib/export';

/** The BOQ document's table: the screen's columns but the cost rate, which is the firm's own figure (CF-TST-03). */
export const BOQ_DOCUMENT_HEADERS = ['Section', 'Item', 'Description', 'Unit', 'Quantity', 'Rate', 'Amount'] as const;

export interface BoqDocumentInput {
  readonly boq: Pick<BoqResponse, 'items' | 'sections' | 'totals'>;
  readonly project: { readonly code: string; readonly name: string; readonly clientName: string };
  readonly firm: { readonly legalName: string };
  readonly company: { readonly gstin: string | null; readonly address: string; readonly documentFooter: string };
  readonly gst: GstEstimateResponse;
  /** The IST day the document is dated, the same day its file is named for. */
  readonly day: string;
}

/** A row of the table's width with a label in Description and a figure in Amount: a subtotal or a total. */
const totalRow = (label: string, amount: string): string[] => ['', '', label, '', '', '', amount];

/**
 * The BOQ as the document a client is sent (CF-TST-03): the firm's letterhead (its registered name, GSTIN and address), the
 * project, its reference and client, the date; the lines with each section's subtotal; the total before GST, the GST and the
 * grand total with the amount in words; and the terms. Every figure is the server's: the lines, the subtotals and the total
 * are projects', the GST finance's at the works-contract rate the tax invoice charges. This prints them and adds nothing up.
 *
 * GST that finance answers absent (no rate loaded for the day, or a provisional one refused, ADR-0014) is stated in words,
 * and the amount in words is then of the total before GST: the document is never refused for want of a rate. Finance's
 * reason is not printed: it is written for the firm's staff (it names Settings › Tax and the operator's draft switch), and
 * this document is the client's. No logo: there is no logo upload (Settings › Company, T-RPT-085, migration 0068), so no
 * output carries one.
 */
export function boqDocument(input: BoqDocumentInput): ExportResult {
  const { boq, project, firm, company, gst, day } = input;
  // The figures are three answers' (projects' lines, subtotals and total; finance's GST on that total, on this day). Each
  // disagreement below is a server fault or a stale answer, refused rather than printed: a document whose grand total is not
  // its total and its GST is worse than none. Comparing two wire strings is not arithmetic.
  const refuse = (message: string): ExportResult => ({ kind: 'refused', error: { code: 'CONFLICT', message: `${message}, so nothing was exported.` } });
  if (boq.totals.value.startsWith('-')) return refuse('The BOQ totals less than nothing');
  if (gst.status === 'present' && (gst.taxable !== boq.totals.value || gst.on !== day)) {
    return refuse('The GST was figured on another total or another day than this BOQ’s');
  }
  const subtotal = new Map(boq.sections.map((s) => [s.section, s.value] as const));
  const closed = new Set<string>();
  const rows: string[][] = [];
  for (const [i, line] of boq.items.entries()) {
    // projects answers a section's lines together (ORDER BY section): one that comes back after its subtotal would print it twice
    if (closed.has(line.section)) return refuse(`The BOQ's lines of ${line.section} came back apart`);
    rows.push([text(line.section), String(line.itemNo), text(line.description), text(line.uom), quantity(line.quantityMicros), rupees(line.rate), rupees(line.amount)]);
    const next = boq.items[i + 1];
    if (next !== undefined && next.section === line.section) continue;
    const value = subtotal.get(line.section);
    // one answer from projects carries both, so a section without its subtotal is a server fault: refused, never a blank cell
    if (value === undefined) return refuse(`The BOQ came back without the subtotal of ${line.section}`);
    closed.add(line.section);
    // the label begins with "Subtotal", so no section name can make the cell a formula
    rows.push([text(line.section), '', `Subtotal, ${line.section}`, '', '', '', rupees(value)]);
  }

  const footer: string[][] = [totalRow('Total before GST', rupees(boq.totals.value))];
  if (gst.status === 'present') {
    footer.push(totalRow(`GST at ${formatBasisPoints(gst.rateBp)}${gst.provisional ? ' (provisional rate)' : ''}`, rupees(gst.gst)));
    footer.push(totalRow('Grand total', rupees(gst.total)));
    footer.push(['', '', `In words: ${rupeesInWords(gst.total)}`]);
    if (gst.provisional) footer.push(['', '', 'Draft: provisional rates. A chartered accountant has not yet verified this GST rate.']);
  } else {
    footer.push(totalRow('GST', 'charged on the tax invoice, at the rate then in force'));
    footer.push(['', '', `Total before GST, in words: ${rupeesInWords(boq.totals.value)}`]);
  }
  // the terms, each in the first column: prose under the Item heading would read as a line of the BOQ
  footer.push([], ['Terms']);
  // PO-16: a BOQ rate excludes tax, which is carried beside it
  footer.push([
    gst.status === 'present'
      ? 'Rates exclude GST. The GST above is at the rate in force on the date of this document; the tax invoice charges the rate in force when it is issued.'
      : 'Rates exclude GST, which the tax invoice charges at the rate in force when it is issued.',
  ]);
  if (company.documentFooter.trim() !== '') footer.push([text(company.documentFooter)]);

  return {
    kind: 'ok',
    headers: [...BOQ_DOCUMENT_HEADERS],
    preamble: [
      [text(firm.legalName)],
      ...(company.gstin === null ? [] : [['GSTIN', text(company.gstin)]]),
      ...(company.address === '' ? [] : [['Address', text(company.address)]]),
      [],
      ['Bill of quantities'],
      ['Project', text(project.name)],
      // a BOQ is the one schedule of its project and has no number of its own: the project's code is its reference
      ['Reference', text(project.code)],
      ['Client', text(project.clientName)],
      ['Dated', day],
    ],
    rows,
    footer,
    count: boq.items.length,
  };
}
