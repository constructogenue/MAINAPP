'use client';

import { useState, type ReactNode } from 'react';
import { Choice, Field, Form, MoneyField, Notes, Notice, type ActionState } from '@cog/design-system';
import { cancelInvoice, raiseInvoice, recordReceipt } from './actions';

/**
 * Raising a tax invoice. The taxable value and where the site is are the
 * inputs; the GST, which heads it falls under and the number are the server's.
 */
export function RaiseInvoiceForm({
  projects,
  inProject = false,
  projectId,
  bills,
}: {
  projects: ReadonlyArray<readonly [string, string]>;
  /** Drawn on a project's own page: the invoice opens there, not on the firm's list (CF-MNY-13). */
  inProject?: boolean;
  /** The project the form is drawn inside: preselected, not left at "Choose…" (J-15 c). */
  projectId?: string | undefined;
  /**
   * Inside a project, what the invoice may bill (J-15-INV): its milestones, and its variations the client signed off. Not
   * offered on the firm's list, where the project is still to be chosen.
   */
  /** What an invoice on this project may bill; `read: false` when that could not be read, so no choice is offered as empty. */
  bills?:
    | { readonly read: true; readonly milestones: ReadonlyArray<readonly [string, string]>; readonly variations: ReadonlyArray<readonly [string, string]> }
    | { readonly read: false }
    | undefined;
}): ReactNode {
  return (
    <Form action={raiseInvoice} submitLabel="Raise the invoice" pendingLabel="Raising…">
      {inProject ? <input type="hidden" name="inProject" value="1" /> : null}
      <Choice name="projectId" label="Project" required options={projects} {...(projectId === undefined ? {} : { defaultValue: projectId })} />
      <div className="row">
        <MoneyField name="taxableAmount" label="Taxable value" required hint="Before GST." />
        <Field
          name="placeOfSupply"
          label="Site's state code"
          required
          hint="Two digits, the way a GSTIN begins — 29 is Karnataka, 27 Maharashtra."
        />
      </div>
      <div className="row">
        <Field name="invoiceDate" label="Dated" type="date" required />
        <Field name="expectedOn" label="Payment expected" type="date" required />
        <Field name="certifiedOn" label="Work certified on" type="date" hint="Optional." />
      </div>
      <Field name="clientGstin" label="Client's GSTIN" hint="Optional. Fifteen characters." />
      <Notes name="clientAddress" label="Client's address" rows={2} hint="As it goes on the tax invoice. Optional." />
      {/* each choice's own "—" is "none": an invoice need bill neither (J-15-INV) */}
      {bills === undefined ? null : !bills.read ? (
        <Notice tone="warn" title="What this invoice bills cannot be chosen just now">
          The project&apos;s milestones and signed variations could not be read, so this invoice would bill neither. Reload the
          page to choose one, or raise it as it is.
        </Notice>
      ) : bills.milestones.length === 0 && bills.variations.length === 0 ? null : (
        // each choice only when there is something to choose: no milestone kept (or the firm keeps none), no variation signed
        <div className="row">
          {bills.milestones.length === 0 ? null : (
            <Choice
              name="milestoneId"
              label="Bills the milestone"
              defaultValue=""
              options={bills.milestones}
              hint="Optional: the stage this invoice bills, so the milestone shows it billed."
            />
          )}
          {/* named as the API names it, so a refusal of it lands on this field (J-15-INV) */}
          {bills.variations.length === 0 ? null : (
            <Choice
              name="changeOrderId"
              label={bills.milestones.length === 0 ? 'Bills the variation' : 'Or bills the variation'}
              defaultValue=""
              options={bills.variations}
              hint={bills.milestones.length === 0 ? 'Optional: a variation the client signed off.' : 'Optional: a variation the client signed off. One milestone or one variation, not both.'}
            />
          )}
        </div>
      )}
      <Notes name="description" label="What it bills" rows={2} />
    </Form>
  );
}

/**
 * A receipt, while something is still due (CF-MNY-14: the server refuses one over the balance). The section stays
 * mounted when the balance reaches nothing, so the receipt that cleared it keeps its confirmation: the form goes, the
 * sentence saying what was recorded stays.
 */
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
    <Form action={cancelInvoice.bind(null, invoiceId)} submitLabel="Cancel this invoice" pendingLabel="Cancelling…">
      <Field
        name="reason"
        label="Why it is cancelled"
        required
        hint="The number stays with this invoice. Once anything is received it cannot be cancelled."
      />
    </Form>
  );
}
