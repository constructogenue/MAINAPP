import type { Terminology } from '@cog/contracts';
import { formatBasisPoints, formatQuantity, formatRupees } from '@cog/money';
import { withTerminology, type RenderRequest, type TemplateValue } from './typst-render.js';

/**
 * The purchase order template, and what it is rendered from (later-list item 13).
 *
 * `sha256` is the template file's: `tests/purchase-order.test.ts` fails when
 * the file changes and this does not, so an archived PDF's version always
 * names the bytes that rendered it. Change the template, bump `version`,
 * update `sha256`.
 */
export const PURCHASE_ORDER_TEMPLATE = {
  template: 'purchase-order',
  version: '4',
  sha256: 'e26eb2dff44b2b1903c10dcb9b5e00976bf9ad999dd78ab4919a3693207a49f1',
} as const;

/**
 * What the order page shows, as procurement reads it, and the parties it is between (O-01): the buyer as tenancy holds the
 * firm (its registered name, GSTIN and address, and the terms its documents carry), the vendor's registration as its
 * record holds it, the project's code, and the retention held under the order. Money is paise on the wire.
 */
export interface PurchaseOrderForRender {
  readonly number: string;
  readonly state: string;
  readonly vendorName: string | null;
  readonly vendorGstin: string | null;
  readonly vendorAddress: string | null;
  /** `signatory`: who signs for the firm, as Settings › Company names them; empty when nobody is named (N-17-DOC). */
  readonly buyer: {
    readonly name: string;
    readonly gstin: string | null;
    readonly address: string;
    readonly terms: string;
    readonly signatory: string;
  };
  readonly projectCode: string | null;
  readonly retentionRateBp: number | null;
  readonly createdAt: string;
  readonly taxable: string;
  readonly gst: string;
  readonly gross: string;
  readonly lines: readonly {
    readonly description: string;
    readonly hsnSac: string;
    readonly uom: string | null;
    readonly quantityMicros: string;
    readonly unitRate: string;
    readonly amount: string;
    readonly gst: string;
  }[];
}

/**
 * What the document says of an order nobody may act on yet, or any longer (O-02): only an approved order is issued, so a
 * draft or one waiting for approval prints as a draft, and a cancelled one as cancelled, on its face and on every page.
 * Empty for an approved order.
 */
export function issueNote(state: string): string {
  if (state === 'approved') return '';
  if (state === 'cancelled') return 'CANCELLED \u2014 NOT FOR ISSUE';
  return 'DRAFT \u2014 NOT FOR ISSUE';
}

/**
 * The order, flattened into the template's inputs. Figures are formatted here,
 * by `packages/money`, and nowhere else: the template prints strings and adds
 * nothing up. No figure is computed — every one is the server's, as stored.
 *
 * Every key is bound for every order, an empty string where there is nothing to say, so a draft's inputs and an approved
 * order's carry the same keys and differ only in what differs between them (O-02 reads them so).
 */
export function purchaseOrderRenderRequest(order: PurchaseOrderForRender, terminology: Terminology): RenderRequest {
  const data: Record<string, TemplateValue> = {
    number: order.number,
    state: order.state,
    issue_note: issueNote(order.state),
    vendor: order.vendorName ?? '',
    vendor_gstin: order.vendorGstin ?? '',
    vendor_address: order.vendorAddress ?? '',
    buyer: order.buyer.name,
    buyer_gstin: order.buyer.gstin ?? '',
    buyer_address: order.buyer.address,
    terms: order.buyer.terms,
    buyer_signatory: order.buyer.signatory.trim(),
    project: order.projectCode ?? '',
    retention: order.retentionRateBp === null ? '' : formatBasisPoints(order.retentionRateBp),
    date: order.createdAt,
    taxable: formatRupees(order.taxable),
    gst: formatRupees(order.gst),
    gross: formatRupees(order.gross),
    line_count: order.lines.length,
  };
  order.lines.forEach((line, i) => {
    const n = String(i + 1);
    data[`l${n}_desc`] = line.description;
    data[`l${n}_hsn`] = line.hsnSac;
    // the unit beside its quantity, as the order states it: "15 m"
    data[`l${n}_qty`] = line.uom === null ? formatQuantity(line.quantityMicros) : `${formatQuantity(line.quantityMicros)} ${line.uom}`;
    data[`l${n}_rate`] = formatRupees(line.unitRate);
    data[`l${n}_amount`] = formatRupees(line.amount);
    data[`l${n}_gst`] = formatRupees(line.gst);
  });
  return withTerminology(
    { template: PURCHASE_ORDER_TEMPLATE.template, templateVersion: PURCHASE_ORDER_TEMPLATE.version, data },
    terminology,
  );
}
