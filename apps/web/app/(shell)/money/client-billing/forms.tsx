'use client';

import { useState, type ReactNode } from 'react';
import { Choice, Field, Form, MoneyField, Notes, Notice, type ActionState } from '@cog/design-system';
import type { ClientDocType } from '@cog/contracts';
import { ZERO, add, compare, formatIndianRupees, fromWire, mulRatio, parseQuantityToParts, parseRupeesToWire, ratio, roundToPaise, toRupeeString, toWire } from '@cog/money';
import { cancelInvoice, convertClientDoc, raiseInvoice, recordReceipt, sendClientDoc } from './actions';

interface LineDraft {
  description: string;
  hsnSac: string;
  qty: string;
  unit: string;
  rateRupees: string;
}

/**
 * Raising a Quote, Proforma Invoice, or Tax Invoice with optional line items.
 */
export function RaiseInvoiceForm({
  projects,
  inProject = false,
  projectId,
  defaultDocType = 'tax_invoice',
  bills,
}: {
  projects: ReadonlyArray<readonly [string, string]>;
  inProject?: boolean;
  projectId?: string | undefined;
  defaultDocType?: ClientDocType;
  bills?:
    | { readonly read: true; readonly milestones: ReadonlyArray<readonly [string, string]>; readonly variations: ReadonlyArray<readonly [string, string]> }
    | { readonly read: false }
    | undefined;
}): ReactNode {
  const [docType, setDocType] = useState<ClientDocType>(defaultDocType);
  const [lines, setLines] = useState<LineDraft[]>([]);

  let computedLineTotal = ZERO;
  const serializedItems: Array<{ description: string; hsnSac?: string; qty: string | number; unit: string; ratePaise: string; amountPaise: string }> = [];
  const lineAmountDisplays: string[] = [];
  for (const l of lines) {
    try {
      const ratePaise = fromWire(parseRupeesToWire(l.rateRupees || '0', 'Rate'));
      const parts = parseQuantityToParts(l.qty || '0', 'Qty');
      const qtyMicros = BigInt(parts.quantityWhole) * 1_000_000n + BigInt(parts.quantityMillionths);
      const amtPaise = mulRatio(ratePaise, ratio(qtyMicros, 1_000_000n), roundToPaise);
      computedLineTotal = add(computedLineTotal, amtPaise);
      lineAmountDisplays.push(formatIndianRupees(toWire(amtPaise)));
      if (l.description.trim() !== '' && qtyMicros > 0n) {
        serializedItems.push({
          description: l.description.trim(),
          ...(l.hsnSac.trim() ? { hsnSac: l.hsnSac.trim() } : {}),
          qty: l.qty.trim() || '1',
          unit: l.unit.trim() || 'Nos',
          ratePaise: toWire(ratePaise),
          amountPaise: toWire(amtPaise),
        });
      }
    } catch {
      lineAmountDisplays.push(formatIndianRupees(toWire(ZERO)));
    }
  }
  const serializedLines = JSON.stringify(serializedItems);

  const submitLabel =
    docType === 'quote' ? 'Create quotation' : docType === 'proforma' ? 'Issue proforma invoice' : 'Raise tax invoice';

  return (
    <Form action={raiseInvoice} submitLabel={submitLabel} pendingLabel="Creating…">
      {inProject ? <input type="hidden" name="inProject" value="1" /> : null}
      <input type="hidden" name="lineItemsJson" value={serializedLines} />

      <div className="row">
        <div className="field">
          <label htmlFor="f-docType">Document type</label>
          <select
            id="f-docType"
            name="docType"
            value={docType}
            onChange={(e) => setDocType(e.target.value as ClientDocType)}
          >
            <option value="quote">Quotation / Estimate</option>
            <option value="proforma">Proforma Invoice (PI)</option>
            <option value="tax_invoice">Tax Invoice (GST)</option>
          </select>
        </div>
        <Choice name="projectId" label="Project" required options={projects} {...(projectId === undefined ? {} : { defaultValue: projectId })} />
      </div>

      <div className="erp-card" style={{ marginBottom: 12 }}>
        <div className="erp-card-head">
          <span>Line Items Breakdown (Optional — auto-calculates Taxable Value)</span>
          <button
            type="button"
            className="erp-btn erp-btn-sm"
            onClick={() => setLines([...lines, { description: '', hsnSac: '9954', qty: '1', unit: 'Sqft', rateRupees: '' }])}
          >
            + Add Line Item
          </button>
        </div>
        {lines.length > 0 && (
          <div className="erp-table-wrap">
            <table className="erp-table">
              <thead>
                <tr>
                  <th>Description</th>
                  <th>HSN/SAC</th>
                  <th>Qty</th>
                  <th>Unit</th>
                  <th>Rate (INR)</th>
                  <th>Amount</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {lines.map((l, idx) => {
                  return (
                    <tr key={idx}>
                      <td>
                        <input
                          className="erp-input"
                          placeholder="Item / Scope description"
                          value={l.description}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...l, description: e.target.value };
                            setLines(next);
                          }}
                        />
                      </td>
                      <td>
                        <input
                          className="erp-input"
                          style={{ width: 90 }}
                          value={l.hsnSac}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...l, hsnSac: e.target.value };
                            setLines(next);
                          }}
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.01"
                          className="erp-input"
                          style={{ width: 80 }}
                          value={l.qty}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...l, qty: e.target.value };
                            setLines(next);
                          }}
                        />
                      </td>
                      <td>
                        <input
                          className="erp-input"
                          style={{ width: 75 }}
                          value={l.unit}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...l, unit: e.target.value };
                            setLines(next);
                          }}
                        />
                      </td>
                      <td>
                        <input
                          type="number"
                          step="0.01"
                          className="erp-input"
                          style={{ width: 110 }}
                          placeholder="0.00"
                          value={l.rateRupees}
                          onChange={(e) => {
                            const next = [...lines];
                            next[idx] = { ...l, rateRupees: e.target.value };
                            setLines(next);
                          }}
                        />
                      </td>
                      <td className="erp-mono">{lineAmountDisplays[idx] ?? formatIndianRupees(toWire(ZERO))}</td>
                      <td>
                        <button
                          type="button"
                          className="erp-btn erp-btn-danger erp-btn-sm"
                          onClick={() => setLines(lines.filter((_, i) => i !== idx))}
                        >
                          ×
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="row">
        <MoneyField
          key={`taxable-${lines.length > 0 && compare(computedLineTotal, ZERO) > 0 ? toWire(computedLineTotal) : 'manual'}`}
          name="taxableAmount"
          label="Taxable value"
          required
          {...(lines.length > 0 && compare(computedLineTotal, ZERO) > 0 ? { defaultValue: toRupeeString(computedLineTotal) } : {})}
          hint="Before GST (auto-filled from line items if added)."
        />
        <Field
          name="placeOfSupply"
          label="Site's state code"
          required
          defaultValue="09"
          hint="Two digits, the way a GSTIN begins — 09 UP, 07 Delhi, 06 Haryana, 29 Karnataka."
        />
      </div>
      <div className="row">
        <Field name="invoiceDate" label="Dated" type="date" defaultValue={new Date().toISOString().slice(0, 10)} required />
        <Field name="expectedOn" label={docType === 'quote' ? 'Target decision / payment date' : 'Payment expected'} type="date" defaultValue={new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 10)} required />
        {docType === 'tax_invoice' ? (
          <Field name="certifiedOn" label="Work certified on" type="date" hint="Optional." />
        ) : (
          <Field name="validUntil" label="Valid until" type="date" hint="Optional validity date for quote/PI." />
        )}
      </div>
      <div className="row">
        <Field name="clientEmail" label="Client email" type="email" hint="Used to send this document directly." />
        <Field name="clientGstin" label="Client's GSTIN" hint="Optional. Fifteen characters." />
      </div>
      <Notes name="clientAddress" label="Client's address" rows={2} hint="As it goes on the document. Optional." />
      <Field name="paymentTerms" label="Payment & commercial terms" hint="Optional (e.g. 50% advance, 40% on delivery, 10% on handover)." />
      {bills === undefined ? null : !bills.read ? (
        <Notice tone="warn" title="What this invoice bills cannot be chosen just now">
          The project&apos;s milestones and signed variations could not be read, so this invoice would bill neither.
        </Notice>
      ) : bills.milestones.length === 0 && bills.variations.length === 0 ? null : (
        <div className="row">
          {bills.milestones.length === 0 ? null : (
            <Choice
              name="milestoneId"
              label="Bills the milestone"
              defaultValue=""
              options={bills.milestones}
              hint="Optional: the stage this document covers."
            />
          )}
          {bills.variations.length === 0 ? null : (
            <Choice
              name="changeOrderId"
              label={bills.milestones.length === 0 ? 'Bills the variation' : 'Or bills the variation'}
              defaultValue=""
              options={bills.variations}
              hint="Optional: a signed variation."
            />
          )}
        </div>
      )}
      <Notes name="description" label="Subject / What it covers" rows={2} />
    </Form>
  );
}

export function SendClientDocForm({
  invoiceId,
  defaultEmail,
  docLabel,
}: {
  invoiceId: string;
  defaultEmail: string;
  docLabel: string;
}): ReactNode {
  return (
    <Form action={sendClientDoc.bind(null, invoiceId)} submitLabel={`Send ${docLabel} to client`} pendingLabel="Sending…">
      <div className="row">
        <Field name="recipientEmail" label="Client email" type="email" required defaultValue={defaultEmail} />
        <Field name="subject" label="Email subject (optional)" placeholder={`${docLabel} from The Parallel Space`} />
      </div>
      <Notes name="message" label="Covering note (optional)" rows={2} />
    </Form>
  );
}

export function ConvertClientDocForm({
  invoiceId,
  targetType,
  inProject,
  label,
}: {
  invoiceId: string;
  targetType: 'proforma' | 'tax_invoice';
  inProject: boolean;
  label: string;
}): ReactNode {
  return (
    <Form action={convertClientDoc.bind(null, invoiceId, targetType, inProject)} submitLabel={label} pendingLabel="Converting…">
      <input type="hidden" name="targetType" value={targetType} />
    </Form>
  );
}

export function ReceiptSection({ invoiceId, due }: { invoiceId: string; due: boolean }): ReactNode {
  const [recorded, setRecorded] = useState<string | null>(null);
  const record = async (previous: ActionState, form: FormData): Promise<ActionState> => {
    const result = await recordReceipt(invoiceId, previous, form);
    if (result.ok !== null) setRecorded(result.ok);
    return result;
  };
  if (due) return <RecordReceiptForm action={record} />;
  return recorded === null ? null : <Notice tone="neutral">{recorded}</Notice>;
}

function RecordReceiptForm({ action }: { action: (previous: ActionState, form: FormData) => Promise<ActionState> }): ReactNode {
  return (
    <Form action={action} submitLabel="Record a receipt" pendingLabel="Recording…">
      <div className="row">
        <MoneyField name="amount" label="Received" required hint="What reached the bank. Together with any tax deducted, never more than is still due." />
        <MoneyField name="tdsDeducted" label="Tax deducted by the client (TDS)" hint="From the client's certificate. It settles the invoice, and is not money received." />
        <Field name="receivedOn" label="Received on" type="date" required />
        <Field name="reference" label="Bank reference" />
      </div>
    </Form>
  );
}

export function CancelInvoiceForm({ invoiceId }: { invoiceId: string }): ReactNode {
  return (
    <Form action={cancelInvoice.bind(null, invoiceId)} submitLabel="Cancel this document" pendingLabel="Cancelling…">
      <Field
        name="reason"
        label="Why it is cancelled"
        required
        hint="The number stays with this document. Once anything is received it cannot be cancelled."
      />
    </Form>
  );
}
