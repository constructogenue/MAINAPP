'use client';

import type { ReactNode } from 'react';
import { useActionState, useEffect, useRef, useState } from 'react';
import {
  ZERO,
  add,
  bp,
  formatIndianRupees,
  formatQuantity,
  formatRupeesOrEmpty,
  fromWire,
  mulRate,
  mulRatio,
  parsePercentToBasisPoints,
  parseQuantityToParts,
  parseRupeesToWire,
  ratio,
  roundToPaise,
  toWire,
} from '@cog/money';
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
interface BoqImportOption {
  readonly id: string;
  readonly section: string;
  readonly itemNo: string;
  readonly description: string;
  readonly uom: string;
  readonly remainingMicros: string;
  readonly costRate: string | null;
}

interface OrderLineDraft {
  readonly key: number;
  readonly description: string;
  readonly hsnSac: string;
  readonly quantity: string;
  readonly unit: string;
  readonly unitRate: string;
  readonly gstPct: string;
}

export function NewOrderForm({
  vendors,
  projects,
  projectRequired,
  defaultProjectId,
  onCreated,
}: {
  vendors: ReadonlyArray<readonly [string, string]>;
  projects: ReadonlyArray<readonly [string, string]>;
  /** A login that reaches only its own projects raises orders on them; the server refuses one on none (ADR-0018). */
  projectRequired: boolean;
  /** The project the address named (`?projectId=`, from the top bar's New menu inside a project): chosen when it is one of the options. */
  defaultProjectId?: string | undefined;
  onCreated?: (() => void) | undefined;
}): ReactNode {
  const initialProject =
    defaultProjectId !== undefined && projects.some(([id]) => id === defaultProjectId) ? defaultProjectId : '';
  const [selectedProjectId, setSelectedProjectId] = useState(initialProject);
  const [boqState, setBoqState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [retry, setRetry] = useState(0);
  const [boqItems, setBoqItems] = useState<readonly BoqImportOption[]>([]);
  const [selectedBoqId, setSelectedBoqId] = useState('');
  const [nextKey, setNextKey] = useState(1);
  const [lines, setLines] = useState<readonly OrderLineDraft[]>([
    { key: 0, description: '', hsnSac: '', quantity: '1', unit: '', unitRate: '', gstPct: '18' },
  ]);
  const [pressed, setPressed] = useState<'price' | 'create'>('create');
  const [priced, priceAction, pricing] = useActionState(priceOrder, PRICED_IDLE);
  const [created, createAction, creating] = useActionState(createOrder, PRICED_IDLE);

  const formRef = useRef<HTMLFormElement>(null);
  const price = useRef<HTMLButtonElement>(null);
  useResetAfterSaving(formRef, creating, created);

  useEffect(() => {
    if (!creating && created.ok !== null && pressed === 'create') {
      setLines([{ key: nextKey, description: '', hsnSac: '', quantity: '1', unit: '', unitRate: '', gstPct: '18' }]);
      setNextKey((k) => k + 1);
      onCreated?.();
    }
  }, [creating, created.ok, pressed, onCreated]);

  useEffect(() => {
    let active = true;
    setBoqState('loading');
    setBoqItems([]);
    setSelectedBoqId('');
    if (!selectedProjectId) {
      setBoqItems([]);
      setSelectedBoqId('');
      return;
    }
    fetch(`/api/boq-items?projectId=${encodeURIComponent(selectedProjectId)}`)
      .then((res) => {
        if (!res.ok) throw new Error('BOQ unavailable');
        return res.json();
      })
      .then((data: { items?: BoqImportOption[] }) => {
        if (!active) return;
        if (!Array.isArray(data.items)) throw new Error('Invalid BOQ');
        setBoqItems(data.items);
        setBoqState('ready');
        setSelectedBoqId('');
      })
      .catch(() => {
        if (active) setBoqState('error');
      });
    return () => {
      active = false;
    };
  }, [selectedProjectId, retry]);

  const importBoqLine = () => {
    const item = boqItems.find((b) => b.id === selectedBoqId);
    if (!item || BigInt(item.remainingMicros) <= 0n || boqState !== 'ready') return;
    const qty = formatQuantity(item.remainingMicros);
    const rate = item.costRate === null ? '' : formatRupeesOrEmpty(item.costRate);
    setSelectedBoqId('');
    const drafted: OrderLineDraft = {
      key: nextKey,
      description: `${item.section} ${item.itemNo} — ${item.description}`.slice(0, 500),
      hsnSac: '',
      quantity: qty,
      unit: item.uom,
      unitRate: rate,
      gstPct: '18',
    };
    setNextKey((k) => k + 1);
    setLines((prev) => {
      if (prev.length === 1 && prev[0]?.description.trim() === '' && prev[0]?.unitRate.trim() === '') {
        return [drafted];
      }
      return [...prev, drafted];
    });
  };

  const updateLine = (key: number, patch: Partial<OrderLineDraft>) => {
    setLines((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  };

  // Zoho-style live preview using BigInt integer paise & micros (no float arithmetic on money)
  const liveTotals = (() => {
    let taxablePaise = ZERO;
    let gstPaise = ZERO;
    const rowAmounts: string[] = [];
    for (const l of lines) {
      try {
        const ratePaise = fromWire(parseRupeesToWire(l.unitRate || '0', 'Rate'));
        const { quantityWhole, quantityMillionths } = parseQuantityToParts(l.quantity || '0', 'Qty');
        const qtyMicros = BigInt(quantityWhole) * 1_000_000n + BigInt(quantityMillionths);
        const lineTaxable = mulRatio(ratePaise, ratio(qtyMicros, 1_000_000n), roundToPaise);
        const lineGst = mulRate(lineTaxable, bp(parsePercentToBasisPoints(l.gstPct || '0', 'GST')), roundToPaise);
        taxablePaise = add(taxablePaise, lineTaxable);
        gstPaise = add(gstPaise, lineGst);
        rowAmounts.push(formatIndianRupees(toWire(lineTaxable)));
      } catch {
        rowAmounts.push(formatIndianRupees(toWire(ZERO)));
      }
    }
    return {
      rowAmounts,
      taxable: toWire(taxablePaise),
      gst: toWire(gstPaise),
      gross: toWire(add(taxablePaise, gstPaise)),
    };
  })();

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
          defaultValue={selectedProjectId}
          onChange={(val) => {
            if (val === selectedProjectId) return;
            setSelectedBoqId('');
            setBoqItems([]);
            setBoqState('loading');
            setSelectedProjectId(val);
          }}
          hint={
            projectRequired
              ? 'Your role reaches only the projects you are on, so an order must be on one of them.'
              : 'Choose a project to import BOQ lines and track this order against its budget.'
          }
        />
        <Field
          name="number"
          label="Order number (optional)"
          hint="Leave blank to assign the next order number automatically."
        />
        <div className="field">
          <label htmlFor="po-payment-terms">Payment terms</label>
          <input
            id="po-payment-terms"
            name="paymentTerms"
            list="po-payment-terms-list"
            placeholder="e.g. 50% advance, 50% on delivery"
          />
          <datalist id="po-payment-terms-list">
            <option value="100% against delivery" />
            <option value="50% advance, 50% on delivery" />
            <option value="30% advance, 70% on delivery" />
            <option value="30 days net credit" />
            <option value="45 days net credit" />
          </datalist>
        </div>
        <Field name="expectedDeliveryDate" label="Expected delivery date" type="date" />
        <Field name="referenceNumber" label="Reference / Quote #" placeholder="Vendor quote or RFQ ref" />
      </div>

      <div className="row">
        <div className="field">
          <label htmlFor="boq-import-select">Import line from project BOQ</label>
          <select
            id="boq-import-select"
            disabled={!selectedProjectId || boqState !== 'ready' || !boqItems.length}
            value={selectedBoqId}
            onChange={(e) => setSelectedBoqId(e.target.value)}
          >
            <option value="">
              {!selectedProjectId
                ? 'Select a project above to load BOQ items…'
                : boqState === 'loading'
                  ? 'Loading BOQ…'
                  : boqState === 'error'
                    ? 'BOQ unavailable'
                    : boqItems.length === 0
                      ? 'No BOQ items on this project'
                      : 'Select a BOQ line to import…'}
            </option>
            {boqItems.map((b) => (
              <option key={b.id} value={b.id} disabled={BigInt(b.remainingMicros) <= 0n}>
                {b.section} {b.itemNo} — {b.description.slice(0, 60)} ({formatQuantity(b.remainingMicros)} {b.uom} left)
              </option>
            ))}
          </select>
        </div>
        <button
          type="button"
          className="btn"
          disabled={!selectedProjectId || !selectedBoqId}
          onClick={importBoqLine}
        >
          Import BOQ line
        </button>
        {selectedProjectId && boqState === 'error' ? (
          <div role="alert">Could not load the BOQ. <button type="button" className="btn" onClick={() => setRetry((n) => n + 1)}>Retry</button></div>
        ) : selectedProjectId && boqItems.length > 0 ? (
          <p className="hint">Fully ordered lines are disabled. Enter the vendor rate where the BOQ has no cost rate.</p>
        ) : null}
      </div>

      <div className="tbl-wrap">
        <table className="tbl" data-stack="fields">
          <thead>
            <tr>
              <th>Description</th>
              <th>HSN/SAC</th>
              <th className="num">Quantity</th>
              <th>Unit</th>
              <th className="num">Unit rate</th>
              <th className="num">GST %</th>
              <th className="num">Amount</th>
              <th>Trade</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {lines.map((line, index) => (
              <tr key={line.key}>
                <td data-label="Description">
                  <input
                    name="lineDescription"
                    value={line.description}
                    onChange={(e) => updateLine(line.key, { description: e.target.value })}
                    aria-label={`Line ${index + 1} description`}
                  />
                </td>
                <td data-label="HSN/SAC">
                  <input
                    name="lineHsnSac"
                    value={line.hsnSac}
                    onChange={(e) => updateLine(line.key, { hsnSac: e.target.value })}
                    size={8}
                    aria-label={`Line ${index + 1} HSN or SAC`}
                  />
                </td>
                <td data-label="Quantity">
                  <input
                    name="lineQuantity"
                    size={8}
                    value={line.quantity}
                    onChange={(e) => updateLine(line.key, { quantity: e.target.value })}
                    aria-label={`Line ${index + 1} quantity`}
                  />
                </td>
                <td data-label="Unit">
                  <input
                    name="lineUnit"
                    value={line.unit}
                    onChange={(e) => updateLine(line.key, { unit: e.target.value })}
                    size={5}
                    maxLength={24}
                    placeholder="nos"
                    aria-label={`Line ${index + 1} unit of measure`}
                  />
                </td>
                <td data-label="Unit rate">
                  <input
                    name="lineUnitRate"
                    required
                    value={line.unitRate}
                    onChange={(e) => updateLine(line.key, { unitRate: e.target.value })}
                    size={10}
                    placeholder="0.00"
                    aria-label={`Line ${index + 1} unit rate`}
                  />
                </td>
                <td data-label="GST %">
                  <input
                    name="lineGstPct"
                    size={6}
                    list="po-gst-rates"
                    value={line.gstPct}
                    onChange={(e) => updateLine(line.key, { gstPct: e.target.value })}
                    placeholder="0"
                    aria-label={`Line ${index + 1} GST rate`}
                  />
                </td>
                <td data-label="Amount" className="num nowrap">
                  {liveTotals.rowAmounts[index] ?? formatIndianRupees(toWire(ZERO))}
                </td>
                <td data-label="Trade">
                  <input
                    name="lineTrade"
                    size={7}
                    maxLength={16}
                    placeholder="ELEC"
                    aria-label={`Line ${index + 1} trade code`}
                  />
                </td>
                <td>
                  {lines.length > 1 ? (
                    <button
                      type="button"
                      className="btn"
                      aria-label={`Remove line ${index + 1}`}
                      onClick={() => setLines((prev) => prev.filter((item) => item.key !== line.key))}
                    >
                      ✕
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <datalist id="po-gst-rates">
        <option value="0" />
        <option value="5" />
        <option value="12" />
        <option value="18" />
        <option value="28" />
      </datalist>

      <div className="actions">
        <button
          type="button"
          className="btn"
          onClick={() => {
            setLines((prev) => [
              ...prev,
              { key: nextKey, description: '', hsnSac: '', quantity: '1', unit: '', unitRate: '', gstPct: '18' },
            ]);
            setNextKey((k) => k + 1);
          }}
        >
          Add a line
        </button>
        {lines.length > 1 ? (
          <button
            type="button"
            className="btn"
            onClick={() => setLines((prev) => prev.slice(0, -1))}
          >
            Remove the last line
          </button>
        ) : null}
      </div>

      <div className="row">
        <div className="field" style={{ flex: '1 1 260px', minWidth: 0 }}>
          <label htmlFor="po-terms-notes">Notes &amp; Terms</label>
          <textarea
            id="po-terms-notes"
            name="termsNotes"
            rows={3}
            placeholder="Delivery instructions, warranty terms, or vendor remarks..."
          />
        </div>
        <div className="panel" style={{ flex: '1 1 260px', minWidth: 0 }}>
          <header>
            <h2>{totals === null ? 'Live Order Summary' : 'Verified Order Summary'}</h2>
          </header>
          <div className="card-b">
            <dl className="kv">
              <dt>Taxable Subtotal</dt>
              <dd className="num">{formatIndianRupees((totals ?? liveTotals).taxable)}</dd>
              <dt>Total GST</dt>
              <dd className="num">{formatIndianRupees((totals ?? liveTotals).gst)}</dd>
              <dt><strong>Grand Total</strong></dt>
              <dd className="num"><strong>{formatIndianRupees((totals ?? liveTotals).gross)}</strong></dd>
            </dl>
          </div>
        </div>
      </div>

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
          {pricing ? 'Calculating...' : 'Calculate total'}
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
      <Drawer title="Edit lines" sub={number} open={open} wide onClose={() => setOpen(false)}>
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
      <datalist id="po-edit-gst-rates">
        <option value="0" />
        <option value="5" />
        <option value="12" />
        <option value="18" />
        <option value="28" />
      </datalist>
      <div className="stack">
        {rows.map(({ index, line }) => (
          <div key={index} className="card">
            <div className="card-b stack">
              <div className="field">
                <label htmlFor={`edit-desc-${index}`}>Line {index + 1} description</label>
                <input
                  id={`edit-desc-${index}`}
                  name="lineDescription"
                  defaultValue={line?.description ?? ''}
                  placeholder="Clear description to remove this line"
                />
                <input type="hidden" name="lineTrade" defaultValue={line?.tradeCode ?? ''} />
                <input type="hidden" name="lineNo" defaultValue={line === undefined ? '' : String(line.lineNo)} />
              </div>
              <div className="row">
                <div className="field">
                  <label htmlFor={`edit-hsn-${index}`}>HSN / SAC</label>
                  <input id={`edit-hsn-${index}`} name="lineHsnSac" defaultValue={line?.hsnSac ?? ''} />
                </div>
                <div className="field">
                  <label htmlFor={`edit-qty-${index}`}>Quantity</label>
                  <input id={`edit-qty-${index}`} name="lineQuantity" defaultValue={line?.quantity ?? '1'} />
                </div>
                <div className="field">
                  <label htmlFor={`edit-unit-${index}`}>Unit</label>
                  <input id={`edit-unit-${index}`} name="lineUnit" maxLength={24} placeholder="nos" defaultValue={line?.uom ?? ''} />
                </div>
                <div className="field">
                  <label htmlFor={`edit-rate-${index}`}>Unit rate</label>
                  <input id={`edit-rate-${index}`} name="lineUnitRate" placeholder="0.00" defaultValue={line?.unitRate ?? ''} />
                </div>
                <div className="field">
                  <label htmlFor={`edit-gst-${index}`}>GST % (0 for tax-free)</label>
                  <input
                    id={`edit-gst-${index}`}
                    name="lineGstPct"
                    list="po-edit-gst-rates"
                    placeholder="0"
                    defaultValue={line?.gstPct ?? '18'}
                  />
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
      <p className="muted">Clear a line's description to remove it. Enter 0 in GST % for tax-free items. The totals are the server's, shown on the order once the lines are saved.</p>
      <div className="actions">
        <button type="button" className="btn" onClick={() => setExtra(extra + 1)}>
          Add a line
        </button>
      </div>
    </Form>
  );
}
