import { formatBasisPoints, formatRupees, rupeesInWords } from '@cog/money';
import type { RenderRequest, TemplateValue } from './typst-render.js';

/**
 * The tax invoice template, and what it is rendered from (O-03).
 *
 * `sha256` is the template file's: `tests/tax-invoice.test.ts` fails when the file changes and this does not, so an archived
 * PDF's version always names the bytes that rendered it. Change the template, bump `version`, update `sha256`.
 */
export const TAX_INVOICE_TEMPLATE = {
  template: 'tax-invoice',
  version: '2',
  sha256: '57ed05abe2e0450834289032596013a7592d927826493f23bb89d03c404fc476',
} as const;

/** What the invoice holds as it was issued, as finance reads it, and the supplier as tenancy holds the firm. Money is paise on the wire. */
export interface TaxInvoiceForRender {
  readonly number: string;
  readonly invoiceDate: string;
  readonly projectCode: string;
  readonly clientName: string;
  readonly clientGstin: string | null;
  readonly clientAddress: string | null;
  readonly placeOfSupply: string;
  readonly supplyType: 'intra_state' | 'inter_state';
  readonly description: string;
  readonly taxable: string;
  readonly headRatesBp: { readonly cgst: number; readonly sgst: number; readonly igst: number };
  readonly cgst: string;
  readonly sgst: string;
  readonly igst: string;
  readonly roundOff: string;
  readonly total: string;
  readonly provisional: boolean;
  readonly state: 'issued' | 'cancelled';
  readonly cancelReason: string | null;
  /** `signatory`: who signed for the supplier as the invoice was issued (0158); `null` when nobody was recorded (N-17-DOC). */
  readonly supplier: { readonly name: string; readonly address: string; readonly gstin: string | null; readonly signatory: string | null };
}

/**
 * The invoice, flattened into the template's inputs. Figures are formatted here, by `packages/money`, and nowhere else: the
 * template prints strings and adds nothing up. Nothing that changes after issue (what was received, what is due) is here:
 * renders are keyed on their inputs, and this is the document that was issued. Every key is bound for every invoice, an
 * empty string where there is nothing to say.
 */
export function taxInvoiceRenderRequest(invoice: TaxInvoiceForRender): RenderRequest {
  const data: Record<string, TemplateValue> = {
    number: invoice.number,
    date: invoice.invoiceDate,
    project: invoice.projectCode,
    supplier: invoice.supplier.name,
    supplier_address: invoice.supplier.address,
    supplier_gstin: invoice.supplier.gstin ?? '',
    supplier_signatory: invoice.supplier.signatory ?? '',
    recipient: invoice.clientName,
    recipient_address: invoice.clientAddress ?? '',
    recipient_gstin: invoice.clientGstin ?? '',
    place_of_supply: invoice.placeOfSupply,
    supply: invoice.supplyType === 'intra_state' ? 'within the state' : 'from another state',
    description: invoice.description,
    taxable: formatRupees(invoice.taxable),
    cgst_rate: formatBasisPoints(invoice.headRatesBp.cgst),
    sgst_rate: formatBasisPoints(invoice.headRatesBp.sgst),
    igst_rate: formatBasisPoints(invoice.headRatesBp.igst),
    cgst: formatRupees(invoice.cgst),
    sgst: formatRupees(invoice.sgst),
    igst: formatRupees(invoice.igst),
    round_off: formatRupees(invoice.roundOff),
    total: formatRupees(invoice.total),
    total_words: rupeesInWords(invoice.total),
    provisional: invoice.provisional ? 'These figures were computed at a rate a chartered accountant has not yet verified.' : '',
    cancelled: invoice.state === 'cancelled' ? (invoice.cancelReason ?? 'This invoice was cancelled after it was issued.') : '',
  };
  return { template: TAX_INVOICE_TEMPLATE.template, templateVersion: TAX_INVOICE_TEMPLATE.version, data };
}
