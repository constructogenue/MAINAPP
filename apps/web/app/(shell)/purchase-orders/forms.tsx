'use client';

import type { ReactNode } from 'react';
import { useActionState, useRef, useState } from 'react';
import { formatIndianRupees } from '@cog/money';
import { Choice, Drawer, Field, Form, IdempotencyKeyField, RefusalLink, submitKeeping, useResetAfterSaving, type ActionState } from '@cog/design-system';
import { PRICED_IDLE } from '@cog/design-system';
import { createOrder, editOrderLines, priceOrder, renameOrder } from './actions';

/**
 * The order form.
 *
 * Lines are added and removed in browser state — that is layout, not
 * arithmetic. **The Amount column is deliberately not here.** The legacy shows
 * one per row from `calcItem` (`POsView.js:45-52`), then an Order Summary with
 * Subtotal, GST, TDS and Net PO Value, all computed in the browser
 * (`POFormModal.js:382-404`), and sends the browser's `netPayable` as the
 * order's value. Here "Price it" asks the server, and the answer that appears
 * is the answer that will be stored.
 */
export function NewOrderForm({
  vendors,
  projects,
  projectRequired,
  defaultProjectId,
}: {
  vendors: ReadonlyArray<readonly [string, string]>;
  projects: ReadonlyArray<readonly [string, string]>;
  /** A login that reaches only its own projects raises orders on them; the server refuses one on none (ADR-0018). */
  projectRequired: boolean;
  /** The project the address named (`?projectId=`, from the top bar's New menu inside a project): chosen when it is one of the options. */
  defaultProjectId?: string | undefined;
}): ReactNode {
  const [rowCount, setRowCount] = useState(1);
  const [pressed, setPressed] = useState<'price' | 'create'>('create');
  const [priced, priceAction, pricing] = useActionState(priceOrder, PRICED_IDLE);
  const [created, createAction, creating] = useActionState(createOrder, PRICED_IDLE);

  const formRef = useRef<HTMLFormElement>(null);
  const price = useRef<HTMLButtonElement>(null);
  useResetAfterSaving(formRef, creating, created);

  const rows = Array.from({ length: rowCount }, (_, index) => index);
  // the totals of whichever the person pressed last: "Price it" after a create replaces the created order's (CF-PO-06)
  const totals = pressed === 'price' ? (priced.totals ?? created.totals) : (created.totals ?? priced.totals);

  return (
    <form
      ref={formRef}
      className="stack"
      onSubmit={(event) =>
        submitKeeping(event, (button) => {
          const isPrice = button === price.current;
          setPressed(isPrice ? 'price' : 'create');
          return isPrice ? priceAction : createAction;
        })
      }
    >
      {/* one key per render of this form: a double click raises one order (ADR-0017) */}
      <IdempotencyKeyField state={created} />
      <div className="row">
        <Choice name="vendorId" label="Vendor" required options={vendors} />
        <Choice
          name="projectId"
          label={projectRequired ? 'Project' : 'Project (optional)'}
          required={projectRequired}
          options={projects}
          {...(defaultProjectId !== undefined && projects.some(([id]) => id === defaultProjectId) ? { defaultValue: defaultProjectId } : {})}
          hint={
            projectRequired
              ? 'Your role reaches only the projects you are on, so an order must be on one of them.'
              : 'Attaching the order is what lets spend group by project id rather than by a LIKE on a name (PROJ-02).'
          }
        />
        <Field
          name="number"
          label="Order number (optional)"
          hint="Leave blank and the server allocates the next one, reserving it in the same transaction."
        />
      </div>

      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>Description</th>
              <th>HSN/SAC</th>
              <th className="num">Quantity</th>
              <th>Unit</th>
              <th className="num">Unit rate</th>
              <th className="num">GST %</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((index) => (
              <tr key={index}>
                <td>
                  <input name="lineDescription" aria-label={`Line ${index + 1} description`} />
                </td>
                <td>
                  <input name="lineHsnSac" size={8} aria-label={`Line ${index + 1} HSN or SAC`} />
                </td>
                <td>
                  <input
                    name="lineQuantity"
                    size={8}
                    defaultValue="1"
                    aria-label={`Line ${index + 1} quantity`}
                  />
                </td>
                <td>
                  <input name="lineUnit" size={5} maxLength={24} placeholder="nos" aria-label={`Line ${index + 1} unit of measure`} />
                </td>
                <td>
                  <input
                    name="lineUnitRate"
                    size={10}
                    placeholder="0.00"
                    aria-label={`Line ${index + 1} unit rate`}
                  />
                </td>
                <td>
                  <input
                    name="lineGstPct"
                    size={5}
                    defaultValue="18"
                    aria-label={`Line ${index + 1} GST rate`}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="actions">
        <button type="button" className="btn" onClick={() => setRowCount(rowCount + 1)}>
          Add a line
        </button>
        {rowCount > 1 ? (
          <button type="button" className="btn" onClick={() => setRowCount(rowCount - 1)}>
            Remove the last line
          </button>
        ) : null}
      </div>

      {totals === null ? null : (
        <div className="panel">
          <header>
            <h2>Server-computed totals</h2>
          </header>
          <div className="card-b">
            <dl className="kv">
              <dt>Taxable</dt>
              <dd className="num">{formatIndianRupees(totals.taxable)}</dd>
              <dt>GST</dt>
              <dd className="num">{formatIndianRupees(totals.gst)}</dd>
              <dt>Gross</dt>
              <dd className="num">{formatIndianRupees(totals.gross)}</dd>
            </dl>
            <p className="muted u-mb0">
              Gross is taxable plus GST. It is <strong>not</strong> net of TDS — PO-23: the
              legacy stores <code>subt + gstSum - tdsAmt</code> as the order value, so every
              existing row is net of a deduction that has not been made.
            </p>
          </div>
        </div>
      )}

      {priced.error === null && created.error === null ? null : (
        <div className="notice refused" role="alert">
          <p>
            <span>{created.error ?? priced.error}</span>
            <RefusalLink link={created.error === null ? priced.link : created.link} />
          </p>
        </div>
      )}
      {created.ok === null ? null : (
        <div className="notice">
          <p>{created.ok}</p>
        </div>
      )}

      <div className="actions">
        <button ref={price} type="submit" className="btn" formAction={priceAction} disabled={pricing || creating}>
          {pricing ? 'Pricing…' : 'Price it'}
        </button>
        <button type="submit" className="btn primary" formAction={createAction} disabled={creating}>
          {creating ? 'Creating…' : 'Create a draft order'}
        </button>
      </div>
    </form>
  );
}

export function RenameOrderForm({
  id,
  number,
  version,
}: {
  id: string;
  number: string;
  version: number;
}): ReactNode {
  return (
    <Form action={renameOrder.bind(null, id)} submitLabel="Rename" pendingLabel="Renaming…">
      <input type="hidden" name="expectedVersion" defaultValue={String(version)} />
      <Field
        name="number"
        label="Order number"
        required
        defaultValue={number}
        hint="One row changes. The number is not the key — the id is."
      />
    </Form>
  );
}

/** A line of an order as its form shows it: every figure already as a person types it (grouped rupees, a plain quantity, a plain percent). */
export interface EditableLine {
  /** Which of the order's lines this is, as its read numbers them: sent back so the line keeps its BOQ link (CF-PO-03). */
  readonly lineNo: number;
  readonly description: string;
  readonly hsnSac: string;
  readonly quantity: string;
  readonly uom: string;
  readonly unitRate: string;
  readonly gstPct: string;
  readonly tradeCode: string;
}

/**
 * "Edit lines" on a draft (CF-PO-03): the vendor and the lines in a drawer, prefilled from the order and sent whole with the
 * version the page drew, so an order edited since is refused rather than overwritten. Nothing here prices anything: the
 * server computes the totals the page shows after the save.
 */
export function EditOrderLinesButton({
  id,
  number,
  version,
  vendorId,
  vendors,
  lines,
}: {
  id: string;
  number: string;
  version: number;
  vendorId: string;
  vendors: ReadonlyArray<readonly [string, string]>;
  lines: readonly EditableLine[];
}): ReactNode {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        Edit lines
      </button>
      <Drawer title="Edit lines" sub={number} open={open} onClose={() => setOpen(false)}>
        <EditLinesForm id={id} number={number} version={version} vendorId={vendorId} vendors={vendors} lines={lines} onSaved={() => setOpen(false)} />
      </Drawer>
    </>
  );
}

function EditLinesForm({
  id,
  number,
  version,
  vendorId,
  vendors,
  lines,
  onSaved,
}: {
  id: string;
  number: string;
  version: number;
  vendorId: string;
  vendors: ReadonlyArray<readonly [string, string]>;
  lines: readonly EditableLine[];
  onSaved: () => void;
}): ReactNode {
  const [extra, setExtra] = useState(0);
  // the vendor the order has is always one of the choices, even one no longer on the list
  const options = vendors.some(([value]) => value === vendorId) ? vendors : [[vendorId, 'Vendor no longer registered'] as const, ...vendors];
  const action = async (previous: ActionState, form: FormData): Promise<ActionState> => {
    const answer = await editOrderLines(id, previous, form);
    if (answer.error === null) onSaved();
    return answer;
  };
  const rows = Array.from({ length: lines.length + extra }, (_, index) => ({ index, line: lines[index] }));
  return (
    <Form action={action} submitLabel="Save the lines" pendingLabel="Saving…">
      <input type="hidden" name="expectedVersion" defaultValue={String(version)} />
      <input type="hidden" name="number" defaultValue={number} />
      <Choice name="vendorId" label="Vendor" required options={options} defaultValue={vendorId} />
      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>Description</th>
              <th>HSN/SAC</th>
              <th className="num">Quantity</th>
              <th>Unit</th>
              <th className="num">Unit rate</th>
              <th className="num">GST %</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ index, line }) => (
              <tr key={index}>
                <td>
                  <input name="lineDescription" defaultValue={line?.description ?? ''} aria-label={`Line ${index + 1} description`} />
                  <input type="hidden" name="lineTrade" defaultValue={line?.tradeCode ?? ''} />
                  {/* which of the order's lines this row is, so its BOQ link stays with it (CF-PO-03); a row added is none */}
                  <input type="hidden" name="lineNo" defaultValue={line === undefined ? '' : String(line.lineNo)} />
                </td>
                <td>
                  <input name="lineHsnSac" size={8} defaultValue={line?.hsnSac ?? ''} aria-label={`Line ${index + 1} HSN or SAC`} />
                </td>
                <td>
                  <input name="lineQuantity" size={8} defaultValue={line?.quantity ?? '1'} aria-label={`Line ${index + 1} quantity`} />
                </td>
                <td>
                  <input name="lineUnit" size={5} maxLength={24} placeholder="nos" defaultValue={line?.uom ?? ''} aria-label={`Line ${index + 1} unit of measure`} />
                </td>
                <td>
                  <input name="lineUnitRate" size={10} placeholder="0.00" defaultValue={line?.unitRate ?? ''} aria-label={`Line ${index + 1} unit rate`} />
                </td>
                <td>
                  <input name="lineGstPct" size={5} defaultValue={line?.gstPct ?? '18'} aria-label={`Line ${index + 1} GST rate`} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted">Clear a line's description to remove it. The totals are the server's, shown on the order once the lines are saved.</p>
      <div className="actions">
        <button type="button" className="btn" onClick={() => setExtra(extra + 1)}>
          Add a line
        </button>
      </div>
    </Form>
  );
}
