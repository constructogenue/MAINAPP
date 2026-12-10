'use client';

import type { ReactNode } from 'react';
import { formatIndianRupeesOrDash, formatQuantity } from '@cog/money';
import { Choice, Field, Form, IdempotencyKeyField, MoneyField, Notes, RefusalLink, useKeptForm } from '@cog/design-system';
import type { ActionState } from '@cog/design-system';
import { addBoqLine, raisePurchaseOrderFromBoq } from './actions';

/** A line an order can be raised against: costed (BOQ-06), through BOQ approval (J-12), and with something left to order (RPT-D-15). */
export function orderableLine(r: BoqRow): boolean {
  return r.costRate !== null && !r.awaitingApproval && r.remainingMicros !== '0';
}

export interface BoqRow {
  readonly id: string;
  readonly section: string;
  readonly itemNo: string;
  readonly description: string;
  readonly uom: string;
  readonly quantityMicros: string;
  /** On orders not cancelled, and what is left to order: the server's (J-04). */
  readonly orderedMicros: string;
  readonly remainingMicros: string;
  readonly rate: string;
  readonly costRate: string | null;
  readonly amount: string;
  readonly version: number;
  readonly awaitingApproval: boolean;
}

/** "1,250.5 of 1,250.5 sqft already on order" (J-04): the drawer's words, as the server's refusal says them. */
export function onOrder(row: Pick<BoqRow, 'orderedMicros' | 'quantityMicros' | 'uom'>): string {
  return `${formatQuantity(row.orderedMicros)} of ${formatQuantity(row.quantityMicros)} ${row.uom} already on order`;
}

export function AddBoqLineForm({ projectId }: { projectId: string }): ReactNode {
  const action = addBoqLine.bind(null, projectId);
  return (
    <Form action={action} submitLabel="Add line" pendingLabel="Adding…">
      <div className="row">
        <Field name="section" label="Section" required placeholder="Flooring" />
        <Field name="itemNo" label="Item no." type="text" placeholder="Auto-generated if blank" />
        <Field name="uom" label="Unit" required placeholder="sqm" />
      </div>
      <Notes
        name="description"
        label="Description"
        rows={3}
        hint="Full technical specification (up to 5,000 characters)."
      />
      <div className="row">
        <Field
          name="quantity"
          label="Quantity"
          required
          placeholder="12.375"
          hint="Up to six decimals, exactly. A seventh is refused rather than truncated."
        />
        <MoneyField
          name="rate"
          label="Client rate"
          required
          hint="Pre-tax. Whether a BOQ rate carries GST is PO-16 and unanswered."
        />
        <MoneyField
          name="costRate"
          label="Cost rate (optional)"
          hint="Leave blank if unknown. Blank stays blank — no margin is assumed."
        />
      </div>
    </Form>
  );
}

/**
 * Choose lines, choose a vendor, raise a DRAFT order.
 *
 * The value is not a field. The server prices the selected lines from their
 * stored cost rates, and refuses any line that has none — which is BOQ-06, the
 * legacy pricing a purchase-order line at the *client-facing* rate when the
 * cost is unknown and at zero when neither is.
 *
 * The selected line count and the fact that nothing here adds up money is the
 * point: the legacy's equivalent bar shows
 * `Estimated PO Budget: ₹{selectedItemsTotalCost}` from a browser `reduce`
 * (`BoqView.js:249`), and that figure is what gets sent as the order value.
 */
export function RaiseOrderFromBoq({
  projectId,
  rows,
  vendors,
}: {
  projectId: string;
  rows: readonly BoqRow[];
  vendors: ReadonlyArray<readonly [string, string]>;
}): ReactNode {
  const action = raisePurchaseOrderFromBoq.bind(null, projectId);
  const { state, pending, refusal, form } = useKeptForm(action);

  // a line with nothing left to order is not offered: the server would refuse it (RPT-D-15), and the note says why (J-04)
  const exhausted = rows.filter((r) => r.costRate !== null && !r.awaitingApproval && r.remainingMicros === '0');
  const orderable = rows.filter(orderableLine);
  const notOrderable = rows.filter((r) => r.costRate === null).length;
  // J-12: a line is ordered against once it has been through "BOQ approval"
  const waiting = rows.filter((r) => r.costRate !== null && r.awaitingApproval).length;

  return (
    <form {...form} className="stack">
      {/* one key per render of this form: a double click raises one order (ADR-0017) */}
      <IdempotencyKeyField state={state} />
      {exhausted.map((r) => (
        <p key={r.id} className="muted">
          {r.section} · {r.itemNo}: {onOrder(r)}, so nothing is left to order on it.
        </p>
      ))}
      {orderable.length === 0 ? (
        exhausted.length > 0 ? null : (
          <p className="muted">
            {waiting > 0
              ? 'Every line with a cost rate is waiting for approval, so nothing can be ordered against them yet.'
              : 'No line here has a cost rate, so no order can be priced from one. Add cost rates first.'}
          </p>
        )
      ) : (
        <div className="tbl-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th />
                <th>Item</th>
                <th>Description</th>
                <th className="num">Quantity</th>
                <th className="num">Cost rate</th>
              </tr>
            </thead>
            <tbody>
              {orderable.map((r) => (
                <tr key={r.id}>
                  <td>
                    {/* the lines chosen in the table, so ticked: raising asks no second choice of them (CF-PRJ-11) */}
                    <input type="checkbox" name="boqItemId" value={r.id} defaultChecked />
                  </td>
                  <td>
                    {r.section} · {r.itemNo}
                  </td>
                  <td>{r.description}</td>
                  <td className="num">
                    {/* what the order is for: what is left of the line (RPT-D-15) */}
                    {formatQuantity(r.remainingMicros)} {r.uom}
                    {r.orderedMicros === '0' ? null : <span className="sub">{onOrder(r)}</span>}
                  </td>
                  <td className="num">{formatIndianRupeesOrDash(r.costRate)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {notOrderable > 0 ? (
        <p className="muted">
          {notOrderable} line{notOrderable === 1 ? ' is' : 's are'} not listed because
          {notOrderable === 1 ? ' it has' : ' they have'} no cost rate. A purchase-order rate
          cannot be derived from a client rate.
        </p>
      ) : null}

      {waiting > 0 && orderable.length > 0 ? (
        <p className="muted">
          {waiting} line{waiting === 1 ? ' is' : 's are'} not listed because {waiting === 1 ? 'it is' : 'they are'} waiting for approval.
        </p>
      ) : null}

      <div className="row">
        <Choice
          name="vendorId"
          label="Vendor"
          required
          options={vendors}
          hint="The order is raised against this vendor."
        />
        <Field
          name="gstPct"
          label="GST rate (%)"
          required
          defaultValue="18"
          hint="Applied by the server to the priced lines."
        />
      </div>

      {refusal === null ? null : (
        <div className="notice refused" role="alert">
          <p>
            <span>{refusal}</span>
            <RefusalLink link={state.link} />
          </p>
        </div>
      )}
      {state.ok === null ? null : (
        <div className="notice">
          <p>{state.ok}</p>
        </div>
      )}

      <div className="actions">
        <button type="submit" className="btn primary" disabled={pending || orderable.length === 0}>
          {pending ? 'Raising…' : 'Raise a draft order'}
        </button>
        <span className="hint">
          It is created as a draft and enters the approval chain like any other order.
        </span>
      </div>
    </form>
  );
}
