'use client';

import type { ReactNode } from 'react';
import { formatRupeesOrEmpty } from '@cog/money';
import type { RateContractDetail } from '@cog/contracts';
import { ActionButton, Choice, Field, Form, MoneyField, Picker } from '@cog/design-system';
import { createRateContract, deleteRateContract, editRateContract, setRateContractStatus } from './actions';

/**
 * One contract, one rate.
 *
 * The vendor is CHOSEN and its id is submitted. Until the picker existed this
 * field asked for a uuid to be typed in by hand — deliberately, because the
 * alternative on offer was a name, and a contract keyed by a vendor name is
 * the identity failure this system exists to remove. `Picker` is what makes
 * both true at once: the person reads a name, the form carries the id.
 */
export function NewRateContractForm({
  vendors,
}: {
  vendors: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}): ReactNode {
  return (
    <Form action={createRateContract} submitLabel="Record contract" pendingLabel="Recording…">
      <div className="row">
        <Picker
          name="vendorId"
          label="Vendor"
          options={vendors}
          required
          hint="Search by name. What is saved is the vendor's id, never the text you typed."
        />
        <Field name="number" label="Contract number" required hint="Yours to choose, and yours to correct later." />
      </div>

      <Field name="title" label="Title" required />

      <div className="row">
        <Choice
          name="status"
          label="Status"
          defaultValue="draft"
          options={[
            ['draft', 'Draft — not yet in force, prices nothing'],
            ['active', 'Active — orders are measured against it'],
          ]}
          hint="A draft is a negotiation. Only an active contract prices anything."
        />
        <Field
          name="paymentTerms"
          label="Payment terms"
          hint="Left empty if not agreed. No default — nobody negotiated “30 Days Net”."
        />
      </div>

      <div className="row">
        <Field
          name="tradeCode"
          label="Trade"
          required
          hint="The trade package code, e.g. ELEC. Uppercased for you."
        />
        <Field name="uom" label="Unit" required hint="What the rate is per: m, sqft, no." />
      </div>

      <Field name="description" label="What is contracted" required />

      <div className="row">
        <MoneyField
          name="contractRate"
          label="Contracted rate"
          hint="Rupees per unit, up to two decimals. No GST — that is carried on the order line."
        />
      </div>

      <div className="row">
        <Field name="validFrom" label="Valid from" type="date" required />
        <Field
          name="validTo"
          label="Valid to"
          type="date"
          required
          hint="Inclusive. Required — the previous system defaults it to 31 December 2026, so a rate outlives its agreement."
        />
      </div>
    </Form>
  );
}

/**
 * What a contract says, editable: its vendor stays, as a contract with another vendor is another contract. The form's first rate is
 * the only one the app ever records; one the API gave more keeps the rest.
 */
export function EditRateContractForm({ contract }: { contract: RateContractDetail }): ReactNode {
  const first = contract.items[0];
  return (
    <Form action={editRateContract.bind(null, contract.id)} submitLabel="Save contract" pendingLabel="Saving…">
      <div className="row">
        <Field name="number" label="Contract number" required defaultValue={contract.number} />
        <Field name="title" label="Title" required defaultValue={contract.title} />
        <Choice
          name="status"
          label="Status"
          required
          defaultValue={contract.status}
          options={[
            ['draft', 'Draft — not yet in force, prices nothing'],
            ['active', 'Active — in force, measures every order line for this trade'],
            // only to one already withdrawn: Withdraw is the control for doing it, and a typo fixed here must not bring it back
            ...(contract.status === 'withdrawn' ? ([['withdrawn', 'Withdrawn — no longer in force']] as const) : []),
          ]}
        />
      </div>
      <Field name="paymentTerms" label="Payment terms" defaultValue={contract.paymentTerms ?? ''} />
      <div className="row">
        <Field name="tradeCode" label="Trade" required defaultValue={first?.tradeCode ?? ''} />
        <Field name="uom" label="Unit" required defaultValue={first?.uom ?? ''} />
      </div>
      <Field name="description" label="What is contracted" required defaultValue={first?.description ?? ''} />
      <div className="row">
        <MoneyField name="contractRate" label="Contracted rate" required defaultValue={formatRupeesOrEmpty(first?.contractRatePaise)} />
        <Field name="validFrom" label="Valid from" type="date" required defaultValue={first?.validFrom ?? ''} />
        <Field name="validTo" label="Valid to" type="date" required defaultValue={first?.validTo ?? ''} />
      </div>
    </Form>
  );
}

/**
 * Every contract, whatever it is doing: the rate analysis above holds only the rates in force. A draft could be recorded and then
 * never seen, used, activated or deleted (CF-PO-09). Edit is a link dressed as a form, as it goes to a page state and changes nothing.
 */
export function ContractControls({
  id,
  status,
  name,
  keep,
}: {
  id: string;
  status: string;
  name: string;
  /** What the address already says (a filter, a view), which pressing Edit does not throw away. */
  keep: Readonly<Record<string, string>>;
}): ReactNode {
  return (
    <div className="row-action">
      {status === 'active' ? null : (
        <ActionButton action={setRateContractStatus.bind(null, id, 'active')} label="Activate" pendingLabel="Activating…" />
      )}
      <form method="get" action="/vendors/rate-contracts#agree-rate">
        {Object.entries(keep).map(([key, value]) => (
          <input key={key} type="hidden" name={key} value={value} />
        ))}
        <input type="hidden" name="edit" value={id} />
        <button type="submit" className="btn sm">
          Edit
        </button>
      </form>
      {status === 'withdrawn' ? null : (
        <ActionButton action={setRateContractStatus.bind(null, id, 'withdrawn')} label="Withdraw" pendingLabel="Withdrawing…" />
      )}
      <ActionButton
        action={deleteRateContract.bind(null, id)}
        label="Delete"
        pendingLabel="Deleting…"
        className="btn danger sm"
        confirm={{
          title: `Delete ${name}?`,
          body: status === 'active' ? 'It is in force: orders stop being measured against it, and it cannot be brought back.' : 'It cannot be brought back.',
        }}
      />
    </div>
  );
}
