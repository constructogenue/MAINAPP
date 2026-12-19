import { randomUUID } from 'node:crypto';
import type { BasisPoints, TenantContext } from '@cog/contracts';
import { add, ZERO, compare, fromWire, bp, formatIndianRupees } from '@cog/money';
import { searchPattern, finishPage, keyset, precedingFilter, type PageQuery } from '@cog/service-kit';
import { assertStatutoryOutputAllowed, type Environment, type ProvenancedRow } from '../domain/go-live-gate.js';
import { RateLookupError, noRateAdvice, rateOn } from '../domain/rate-table.js';
import { RATE_KEYS } from '../domain/statutory-catalogue.js';
import { buildVoucherXml } from '../domain/tally-xml.js';
import { headRates } from '../domain/gst.js';
import { stageVoucher } from '../infrastructure/voucher-queue.js';
import {
  TaxInvoiceRefused,
  invoiceLedgerEntries,
  invoiceTax,
  stateOfGstin,
  supplyTypeFor,
  type InvoiceTax,
} from '../domain/tax-invoice.js';
import { loadPaymentRules } from './payments.js';
import type { TxLike } from './tax-rates.js';

/**
 * Client billing: tax invoices, receipts against them, and what is still due.
 *
 * Raising an invoice is split like paying a bill. `prepareClientInvoice` reads
 * the rate, works out the tax and passes the go-live gate, writing nothing; the
 * host then takes a number from the tax-invoice series and
 * `recordClientInvoice` writes, in one savepoint. A refused invoice takes no
 * number (CA-09).
 *
 * An invoice is never deleted and its number never reused (CA-18). Cancelling
 * keeps both, and is refused once money has been received against it, or the
 * client has deducted tax from it (J-11) — that is a credit note, which is not
 * built.
 */

export class ClientInvoiceNotFound extends Error {
  override readonly name = 'ClientInvoiceNotFound';
}

export type ClientDocType = 'quote' | 'proforma' | 'tax_invoice';

export interface ClientDocLineItem {
  readonly description: string;
  readonly hsnSac?: string | undefined;
  readonly qty: number;
  readonly unit: string;
  readonly ratePaise: string;
  readonly amountPaise: string;
}

export interface ClientInvoice {
  readonly id: string;
  readonly docType: ClientDocType;
  readonly number: string;
  readonly projectId: string;
  readonly projectCode: string;
  readonly clientName: string;
  readonly clientEmail: string;
  readonly clientGstin: string | null;
  readonly clientAddress: string | null;
  readonly supplier: { readonly name: string; readonly address: string; readonly gstin: string | null; readonly signatory: string | null } | null;
  /** What it bills (0164, J-15-INV): a milestone of its project, or a variation the client signed off, or neither. */
  readonly milestoneId: string | null;
  readonly changeOrderId: string | null;
  readonly invoiceDate: string;
  readonly expectedOn: string;
  readonly validUntil: string | null;
  readonly certifiedOn: string | null;
  readonly description: string;
  readonly paymentTerms: string;
  readonly lineItems: readonly ClientDocLineItem[];
  readonly supplierState: string;
  readonly placeOfSupply: string;
  readonly supplyType: 'intra_state' | 'inter_state';
  /** The rate each head is charged at, as the invoice states it (Rule 46), by `headRates`. */
  readonly headRatesBp: { readonly cgst: number; readonly sgst: number; readonly igst: number };
  readonly taxable: string;
  readonly gstRateBp: number;
  readonly cgst: string;
  readonly sgst: string;
  readonly igst: string;
  /** The difference rounding the total to the rupee made — its own line (CA-02). */
  readonly roundOff: string;
  readonly total: string;
  readonly received: string;
  /** What the client held back as TDS: it settles the invoice, and is not money received. */
  readonly tdsDeducted: string;
  /** What is still owed; nothing on a cancelled invoice. */
  readonly balance: string;
  readonly provisional: boolean;
  readonly state: 'issued' | 'cancelled';
  readonly cancelReason: string | null;
  readonly sentAt: string | null;
  readonly sentToEmail: string;
  readonly sendCount: number;
  readonly sourceDocId: string | null;
  readonly createdAt: string;
}

type InvoiceRow = {
  id: string;
  doc_type: string;
  number: string;
  project_id: string;
  project_code: string;
  client_name: string;
  client_email: string;
  client_gstin: string | null;
  client_address: string | null;
  supplier_name: string | null;
  supplier_address: string | null;
  supplier_gstin: string | null;
  supplier_signatory: string | null;
  milestone_id: string | null;
  change_order_id: string | null;
  invoice_date: string;
  expected_on: string;
  valid_until: string | null;
  certified_on: string | null;
  description: string;
  payment_terms: string;
  line_items_json: ClientDocLineItem[] | null;
  supplier_state: string;
  place_of_supply: string;
  supply_type: string;
  taxable: string;
  gst_rate_bp: number;
  cgst: string;
  sgst: string;
  igst: string;
  round_off: string;
  total: string;
  received: string;
  tds_deducted: string;
  balance: string;
  provisional: boolean;
  state: string;
  cancel_reason: string | null;
  sent_at: string | null;
  sent_to_email: string;
  send_count: number;
  source_doc_id: string | null;
  created_at: string;
};

const INVOICE_SELECT = `SELECT i.id, i.doc_type, i.number, i.project_id, i.project_code, i.client_name, i.client_email, i.client_gstin, i.client_address,
         i.supplier_name, i.supplier_address, i.supplier_gstin, i.supplier_signatory,
         i.milestone_id::text AS milestone_id, i.change_order_id::text AS change_order_id,
         i.invoice_date::text AS invoice_date, i.expected_on::text AS expected_on,
         i.valid_until::text AS valid_until,
         i.certified_on::text AS certified_on, i.description, i.payment_terms, i.line_items_json, i.supplier_state, i.place_of_supply,
         i.supply_type, i.taxable::text AS taxable, i.gst_rate_bp, i.cgst::text AS cgst,
         i.sgst::text AS sgst, i.igst::text AS igst, i.round_off::text AS round_off,
         i.total::text AS total,
         COALESCE(r.received, 0)::text AS received,
         COALESCE(r.tds_deducted, 0)::text AS tds_deducted,
         (CASE WHEN i.state = 'cancelled' OR i.doc_type <> 'tax_invoice' THEN 0 ELSE i.total - COALESCE(r.received, 0) - COALESCE(r.tds_deducted, 0) END)::text AS balance,
         i.provisional, i.state, i.cancel_reason, i.sent_at::text AS sent_at, i.sent_to_email, i.send_count, i.source_doc_id::text AS source_doc_id, i.created_at::text AS created_at
    FROM finance.client_invoices i
    LEFT JOIN (
      SELECT tenant_id, invoice_id, SUM(amount) AS received, SUM(tds_deducted) AS tds_deducted
        FROM finance.client_receipts
       GROUP BY tenant_id, invoice_id
    ) r ON r.tenant_id = i.tenant_id AND r.invoice_id = i.id`;

function toInvoice(r: InvoiceRow): ClientInvoice {
  const docType: ClientDocType = r.doc_type === 'quote' || r.doc_type === 'proforma' ? r.doc_type : 'tax_invoice';
  return {
    id: r.id,
    docType,
    number: r.number,
    projectId: r.project_id,
    projectCode: r.project_code,
    clientName: r.client_name,
    clientEmail: r.client_email ?? '',
    clientGstin: r.client_gstin,
    clientAddress: r.client_address,
    supplier: r.supplier_name === null ? null : { name: r.supplier_name, address: r.supplier_address ?? '', gstin: r.supplier_gstin, signatory: r.supplier_signatory },
    milestoneId: r.milestone_id,
    changeOrderId: r.change_order_id,
    invoiceDate: r.invoice_date,
    expectedOn: r.expected_on,
    validUntil: r.valid_until,
    certifiedOn: r.certified_on,
    description: r.description,
    paymentTerms: r.payment_terms ?? '',
    lineItems: Array.isArray(r.line_items_json) ? r.line_items_json : [],
    supplierState: r.supplier_state,
    placeOfSupply: r.place_of_supply,
    supplyType: r.supply_type === 'inter_state' ? 'inter_state' : 'intra_state',
    headRatesBp: headRates(bp(r.gst_rate_bp), r.supply_type === 'inter_state' ? 'inter_state' : 'intra_state'),
    taxable: r.taxable,
    gstRateBp: r.gst_rate_bp,
    cgst: r.cgst,
    sgst: r.sgst,
    igst: r.igst,
    roundOff: r.round_off,
    total: r.total,
    received: r.received,
    tdsDeducted: r.tds_deducted,
    balance: r.balance,
    provisional: r.provisional,
    state: r.state === 'cancelled' ? 'cancelled' : 'issued',
    cancelReason: r.cancel_reason,
    sentAt: r.sent_at,
    sentToEmail: r.sent_to_email ?? '',
    sendCount: r.send_count ?? 0,
    sourceDocId: r.source_doc_id,
    createdAt: r.created_at,
  };
}

export async function getClientInvoice(tx: TxLike, id: string): Promise<ClientInvoice> {
  const rows = await tx.query<InvoiceRow>(`${INVOICE_SELECT} WHERE i.id = $1`, [id]);
  const row = rows[0];
  if (row === undefined) throw new ClientInvoiceNotFound('No such invoice.');
  return toInvoice(row);
}

export interface InvoicePreparation {
  readonly supplierState: string;
  readonly placeOfSupply: string;
  readonly rate: BasisPoints;
  readonly tax: InvoiceTax;
  readonly provisional: boolean;
  readonly rowsUsed: readonly ProvenancedRow[];
}

/**
 * Work out a tax invoice and pass it through the go-live gate — writing
 * nothing. No invoice without the organisation's GSTIN, and none is invented.
 */
export async function prepareClientInvoice(
  tx: TxLike,
  input: {
    readonly docType?: ClientDocType;
    readonly taxableWire: string;
    readonly invoiceDate: string;
    readonly supplierGstin: string | null;
    readonly placeOfSupply: string;
  },
  environment: Environment,
): Promise<InvoicePreparation> {
  const isTaxInvoice = (input.docType ?? 'tax_invoice') === 'tax_invoice';
  if (isTaxInvoice && input.supplierGstin === null) {
    throw new TaxInvoiceRefused("A tax invoice carries the organisation's GSTIN, and none is recorded — Settings › Company.");
  }
  const taxable = fromWire(input.taxableWire);
  if (compare(taxable, ZERO) <= 0) throw new TaxInvoiceRefused('An invoice needs a taxable value above nothing.');

  const supplierState = input.supplierGstin !== null ? stateOfGstin(input.supplierGstin) : input.placeOfSupply;
  const supplyType = supplyTypeFor(supplierState, input.placeOfSupply);

  const { rates } = await loadPaymentRules(tx);
  let rateRow;
  try {
    rateRow = rateOn(rates, RATE_KEYS.gstWorksContract, input.invoiceDate);
  } catch (error) {
    if (error instanceof RateLookupError) {
      if (!isTaxInvoice) {
        return {
          supplierState,
          placeOfSupply: input.placeOfSupply,
          rate: bp(0),
          tax: invoiceTax(taxable, bp(0), supplyType),
          provisional: true,
          rowsUsed: [],
        };
      }
      const advice = noRateAdvice(rates.filter((r) => r.key === RATE_KEYS.gstWorksContract), input.invoiceDate, 'Load the provisional statutory values in Settings › Tax.');
      throw new TaxInvoiceRefused(`${error.message}. ${advice}`);
    }
    throw error;
  }
  const rowsUsed: ProvenancedRow[] = [{ key: rateRow.key, status: rateRow.status, questionRef: rateRow.questionRef }];
  const provisional = isTaxInvoice
    ? assertStatutoryOutputAllowed('tax_invoice', rowsUsed, environment).provisional
    : rateRow.status === 'provisional';

  return {
    supplierState,
    placeOfSupply: input.placeOfSupply,
    rate: rateRow.rate,
    tax: invoiceTax(taxable, rateRow.rate, supplyType),
    provisional,
    rowsUsed,
  };
}

/** Record a prepared invoice. The caller supplies the number, taken in this transaction. */
export async function recordClientInvoice(
  tx: TxLike,
  ctx: TenantContext,
  prepared: InvoicePreparation,
  input: {
    readonly docType?: ClientDocType | undefined;
    readonly number: string;
    readonly project: { readonly id: string; readonly code: string; readonly clientName: string };
    readonly clientEmail?: string | undefined;
    readonly clientGstin: string | null;
    readonly clientAddress: string | null;
    /** The firm as registered when the invoice is issued: kept with it, never read back from the profile after. */
    readonly supplier: { readonly name: string; readonly address: string; readonly gstin: string | null; readonly signatory: string | null };
    readonly invoiceDate: string;
    readonly expectedOn: string;
    readonly validUntil?: string | null | undefined;
    readonly certifiedOn: string | null;
    readonly description: string;
    readonly paymentTerms?: string | undefined;
    readonly lineItems?: readonly ClientDocLineItem[] | undefined;
    readonly tallyCompany: string;
    /** What it bills, checked by the composition root against the project (J-15-INV). */
    readonly milestoneId?: string | null | undefined;
    readonly changeOrderId?: string | null | undefined;
    readonly sourceDocId?: string | null | undefined;
  },
): Promise<ClientInvoice> {
  if (input.expectedOn < input.invoiceDate) {
    throw new TaxInvoiceRefused('Payment cannot be expected before the invoice is dated.');
  }
  const docType: ClientDocType = input.docType ?? 'tax_invoice';
  const id = randomUUID();
  await tx.query(
    `INSERT INTO finance.client_invoices
       (tenant_id, id, doc_type, number, project_id, project_code, client_name, client_email, client_gstin, invoice_date,
        expected_on, valid_until, certified_on, description, payment_terms, line_items_json, supplier_state, place_of_supply, supply_type,
        taxable, gst_rate_bp, cgst, sgst, igst, round_off, total, provisional, rows_used, created_by, client_address,
        supplier_name, supplier_address, supplier_gstin, supplier_signatory, milestone_id, change_order_id, source_doc_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11::date, $12::date, $13::date, $14, $15, $16::jsonb, $17, $18, $19,
             $20, $21, $22, $23, $24, $25, $26, $27, $28::jsonb, $29, $30, $31, $32, $33, $34, $35, $36, $37)`,
    [
      ctx.tenantId,
      id,
      docType,
      input.number,
      input.project.id,
      input.project.code,
      input.project.clientName,
      input.clientEmail?.trim() ?? '',
      input.clientGstin,
      input.invoiceDate,
      input.expectedOn,
      input.validUntil ?? null,
      input.certifiedOn,
      input.description,
      input.paymentTerms?.trim() ?? '',
      JSON.stringify(input.lineItems ?? []),
      prepared.supplierState,
      prepared.placeOfSupply,
      prepared.tax.supplyType,
      prepared.tax.taxable,
      prepared.rate,
      prepared.tax.cgst,
      prepared.tax.sgst,
      prepared.tax.igst,
      prepared.tax.roundOff,
      prepared.tax.invoiceTotal,
      prepared.provisional,
      JSON.stringify(prepared.rowsUsed.map((r) => ({ key: r.key, status: r.status, questionRef: r.questionRef ?? null }))),
      ctx.principal.id,
      input.clientAddress,
      input.supplier.name,
      input.supplier.address === '' ? null : input.supplier.address,
      input.supplier.gstin,
      // who signs it, as issued (0158); nobody named is NULL, never an empty name
      input.supplier.signatory === null || input.supplier.signatory.trim() === '' ? null : input.supplier.signatory.trim(),
      input.milestoneId ?? null,
      input.changeOrderId ?? null,
      input.sourceDocId ?? null,
    ],
  );

  // Quotes and Proforma Invoices are commercial documents and never generate Tally Sales vouchers.
  if (!prepared.provisional && docType === 'tax_invoice') {
    const remoteId = `invoice:${id}`;
    const xml = buildVoucherXml({
      remoteId,
      voucherType: 'Sales',
      voucherNumber: input.number,
      date: input.invoiceDate,
      company: input.tallyCompany,
      partyLedger: input.project.clientName,
      narration: input.description === '' ? 'Tax invoice' : input.description,
      entries: invoiceLedgerEntries(input.project.clientName, prepared.tax),
    });
    await stageVoucher(tx, { id: randomUUID(), kind: 'invoice', xml, remoteId, source: { kind: 'client_invoice', id } });
  }

  return getClientInvoice(tx, id);
}

/**
 * Record what the client paid. Refused on a cancelled invoice, for nothing, for
 * more than is still due, or dated before the invoice. The invoice row is
 * locked first, so two receipts at once cannot together pay more than the total.
 */
export async function recordClientReceipt(
  tx: TxLike,
  ctx: TenantContext,
  invoiceId: string,
  input: { readonly receivedOn: string; readonly amountWire: string; readonly tdsDeductedWire?: string | undefined; readonly reference: string },
): Promise<ClientInvoice> {
  await tx.query(`SELECT id FROM finance.client_invoices WHERE id = $1 FOR UPDATE`, [invoiceId]);
  const invoice = await getClientInvoice(tx, invoiceId);
  if (invoice.state === 'cancelled') throw new TaxInvoiceRefused('This invoice is cancelled.');
  if (invoice.docType !== 'tax_invoice') throw new TaxInvoiceRefused('Receipts can only be recorded against a tax invoice.');
  const amount = fromWire(input.amountWire);
  const tdsDeducted = fromWire(input.tdsDeductedWire ?? '0');
  if (compare(amount, ZERO) < 0 || compare(tdsDeducted, ZERO) < 0) throw new TaxInvoiceRefused('A receipt cannot be for less than nothing.');
  if (compare(add(amount, tdsDeducted), ZERO) <= 0) throw new TaxInvoiceRefused('A receipt is for more than nothing.');
  if (compare(add(amount, tdsDeducted), fromWire(invoice.balance)) > 0) {
    throw new TaxInvoiceRefused('That is more than is still due on this invoice.');
  }
  if (input.receivedOn < invoice.invoiceDate) {
    throw new TaxInvoiceRefused('A receipt cannot be dated before its invoice.');
  }
  await tx.query(
    `INSERT INTO finance.client_receipts
       (tenant_id, id, invoice_id, received_on, amount, tds_deducted, reference, created_by)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8)`,
    [ctx.tenantId, randomUUID(), invoiceId, input.receivedOn, amount, tdsDeducted, input.reference, ctx.principal.id],
  );
  return getClientInvoice(tx, invoiceId);
}

/** Cancel an invoice, keeping its number (CA-18). Refused once anything has settled any of it. */
export async function cancelClientInvoice(
  tx: TxLike,
  ctx: TenantContext,
  invoiceId: string,
  reason: string,
): Promise<ClientInvoice> {
  // locked, as a receipt locks it: the two cannot pass each other
  await tx.query(`SELECT id FROM finance.client_invoices WHERE id = $1 FOR UPDATE`, [invoiceId]);
  const invoice = await getClientInvoice(tx, invoiceId);
  if (invoice.state === 'cancelled') throw new TaxInvoiceRefused('This invoice is already cancelled.');
  if (compare(fromWire(invoice.received), ZERO) > 0) {
    throw new TaxInvoiceRefused(
      'Money has been received against this invoice, so it cannot be cancelled — that needs a credit note, which is not built.',
    );
  }
  // what the client deducted settles it as cash does, and is not cash (J-11)
  if (compare(fromWire(invoice.tdsDeducted), ZERO) > 0) {
    throw new TaxInvoiceRefused(
      'The client has deducted tax from this invoice, so it cannot be cancelled — that needs a credit note, which is not built.',
    );
  }
  const updated = await tx.query<{ id: string }>(
    `UPDATE finance.client_invoices
        SET state = 'cancelled', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3
      WHERE id = $1 AND state = 'issued'
      RETURNING id`,
    [invoiceId, ctx.principal.id, reason],
  );
  if (updated.length === 0) throw new TaxInvoiceRefused('This invoice was cancelled by someone else first.');
  return getClientInvoice(tx, invoiceId);
}

export interface ClientInvoicePage {
  readonly items: readonly ClientInvoice[];
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly count: number;
  /** Rows matching the filters that sort before the first item (D-14). */
  readonly position: number;
}

/** Invoices, newest first. `projectIds` narrows to a client login's projects. */
export interface ClientInvoiceFilter {
  readonly projectIds?: readonly string[] | undefined;
  readonly docType?: ClientDocType | undefined;
  /** `issued` or `cancelled`. */
  readonly state?: string | undefined;
  /** ILIKE over the number, the client's name or the project code — the list's search box. */
  readonly q?: string | undefined;
}

export async function listClientInvoices(tx: TxLike, page: PageQuery, filter: ClientInvoiceFilter = {}): Promise<ClientInvoicePage> {
  const params: unknown[] = [
    filter.projectIds === undefined ? null : [...filter.projectIds],
    filter.state ?? null,
    searchPattern(filter.q),
    filter.docType ?? null,
  ];
  const where = `($1::uuid[] IS NULL OR i.project_id = ANY($1::uuid[]))
               AND ($2::text IS NULL OR i.state = $2)
               AND ($3::text IS NULL OR i.number ILIKE $3 OR i.client_name ILIKE $3 OR i.project_code ILIKE $3)
               AND ($4::text IS NULL OR i.doc_type = $4)`;
  const k = keyset(page, 'i.invoice_date', 'i.id', 'date', true, params.length + 1);
  const rows = await tx.query<InvoiceRow>(
    `${INVOICE_SELECT}
      WHERE ${where} AND ${k.where}
      ORDER BY ${k.orderBy}
      LIMIT $${params.length + 1 + k.params.length}`,
    [...params, ...k.params, page.limit + 1],
  );
  const paged = finishPage(rows, page, (r) => ({ key: r.invoice_date, id: r.id }));
  const first = paged.items[0];
  const before = precedingFilter('i.invoice_date', 'i.id', 'date', true, first === undefined ? undefined : { key: first.invoice_date, id: first.id }, params.length + 1);
  const [counted] = await tx.query<{ n: number; position: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE ${before.sql})::int AS position
       FROM finance.client_invoices i WHERE ${where}`,
    [...params, ...before.params],
  );
  return {
    items: paged.items.map(toInvoice),
    nextCursor: paged.nextCursor,
    prevCursor: paged.prevCursor,
    count: counted?.n ?? 0,
    position: counted?.position ?? 0,
  };
}

export interface ReceivablesSummary {
  readonly invoiced: string;
  readonly received: string;
  readonly balance: string;
  /** Owed on invoices whose expected date has passed. */
  readonly overdue: string;
  readonly openCount: number;
  /** The receivable expected soonest, with the date its work was certified when it was. */
  readonly nextExpected: {
    readonly number: string;
    readonly expectedOn: string;
    readonly certifiedOn: string | null;
    readonly balance: string;
  } | null;
}

/** Over every issued invoice, never over a page. `projectIds` narrows it the way the list is narrowed. */
export async function receivablesSummary(
  tx: TxLike,
  today: string,
  filter: { readonly projectIds?: readonly string[] | undefined } = {},
): Promise<ReceivablesSummary> {
  const projects = filter.projectIds === undefined ? null : [...filter.projectIds];
  const balances = (projectsParam: string): string => `SELECT i.number, i.expected_on, i.certified_on, i.total,
                           COALESCE(r.received, 0) AS received,
                           i.total - COALESCE(r.settled, 0) AS balance
                      FROM finance.client_invoices i
                      LEFT JOIN (
                        SELECT tenant_id, invoice_id, SUM(amount) AS received, SUM(amount + tds_deducted) AS settled
                          FROM finance.client_receipts
                         GROUP BY tenant_id, invoice_id
                      ) r ON r.tenant_id = i.tenant_id AND r.invoice_id = i.id
                     WHERE i.state = 'issued'
                       AND i.doc_type = 'tax_invoice'
                       AND (${projectsParam}::uuid[] IS NULL OR i.project_id = ANY(${projectsParam}::uuid[]))`;
  const [totals] = await tx.query<{
    invoiced: string;
    received: string;
    balance: string;
    overdue: string;
    open_count: number;
  }>(
    `WITH balances AS (${balances('$2')})
     SELECT COALESCE(SUM(total), 0)::text AS invoiced,
            COALESCE(SUM(received), 0)::text AS received,
            COALESCE(SUM(balance), 0)::text AS balance,
            COALESCE(SUM(balance) FILTER (WHERE expected_on < $1::date AND balance > 0), 0)::text AS overdue,
            count(*) FILTER (WHERE balance > 0)::int AS open_count
       FROM balances`,
    [today, projects],
  );
  const [next] = await tx.query<{ number: string; expected_on: string; certified_on: string | null; balance: string }>(
    `WITH balances AS (${balances('$1')})
     SELECT number, expected_on::text AS expected_on, certified_on::text AS certified_on, balance::text AS balance
       FROM balances
      WHERE balance > 0
      ORDER BY expected_on, number
      LIMIT 1`,
    [projects],
  );
  return {
    invoiced: totals?.invoiced ?? '0',
    received: totals?.received ?? '0',
    balance: totals?.balance ?? '0',
    overdue: totals?.overdue ?? '0',
    openCount: totals?.open_count ?? 0,
    nextExpected:
      next === undefined
        ? null
        : { number: next.number, expectedOn: next.expected_on, certifiedOn: next.certified_on, balance: next.balance },
  };
}

export async function allocateCommercialDocNumber(
  tx: TxLike,
  tenantId: string,
  docType: 'quote' | 'proforma',
  dateStr: string,
): Promise<string> {
  const prefix = docType === 'quote' ? 'QT' : 'PI';
  const year = dateStr.slice(0, 4) || String(new Date().getFullYear());
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`commercial_doc_${tenantId}_${docType}_${year}`]);
  const rows = await tx.query<{ max_seq: number }>(
    `SELECT COALESCE(MAX(NULLIF(substring(number from '[0-9]+$'), '')::int), 0)::int AS max_seq
       FROM finance.client_invoices
      WHERE tenant_id = $1 AND doc_type = $2 AND number LIKE $3`,
    [tenantId, docType, `${prefix}/${year}/%`],
  );
  const seq = (rows[0]?.max_seq ?? 0) + 1;
  return `${prefix}/${year}/${String(seq).padStart(4, '0')}`;
}

export async function recordClientDocumentSend(
  tx: TxLike,
  invoiceId: string,
  recipientEmail: string,
): Promise<{ invoice: ClientInvoice; totalInr: string }> {
  const existing = await tx.query<{ state: string }>(
    `SELECT state FROM finance.client_invoices WHERE id = $1 FOR UPDATE`,
    [invoiceId],
  );
  if (existing.length === 0) throw new ClientInvoiceNotFound('No such client document.');
  if (existing[0]!.state !== 'issued') throw new TaxInvoiceRefused('Cancelled documents cannot be sent to clients.');
  const rows = await tx.query<{ id: string }>(
    `UPDATE finance.client_invoices
        SET sent_at = now(),
            sent_to_email = $2,
            send_count = send_count + 1,
            client_email = CASE WHEN client_email = '' THEN $2 ELSE client_email END
      WHERE id = $1 AND state = 'issued'
      RETURNING id`,
    [invoiceId, recipientEmail.trim()],
  );
  if (rows.length === 0) throw new ClientInvoiceNotFound('No such client document.');
  const invoice = await getClientInvoice(tx, invoiceId);
  return { invoice, totalInr: formatIndianRupees(invoice.total) };
}
