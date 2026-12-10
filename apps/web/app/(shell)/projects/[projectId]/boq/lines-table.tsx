'use client';

import { Fragment, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { formatQuantity } from '@cog/money';
import { BulkBar, Drawer, Money, MoneyExact, Pill, RowKebab, useRowSelection } from '@cog/design-system';
import { withoutSelection } from '../../../../../lib/read-only-rows';
import { DeleteLineButton } from './delete';
import { RaiseOrderFromBoq, orderableLine, type BoqRow } from './forms';

/**
 * The Lines table — `docs/design/06-projects.html`, "Project › Build › BOQ —
 * three lines selected": spreadsheet-like, one group row per trade, the
 * check column, the client value in the foot, and the bulk bar above it
 * when lines are selected. A client island because `useRowSelection` and the
 * drawer's open state are.
 *
 * Selecting rows and opening the drawer reuses `RaiseOrderFromBoq` from
 * `forms.tsx` unchanged — filtered to the selected ids — which prices from
 * the stored cost rates on the server and refuses a line with none (BOQ-06).
 *
 * **The bulk bar shows a count, never a sum.** No endpoint returns the total
 * of an arbitrary set of lines, and summing `amount` client-side is exactly
 * the BOQ-01 pattern this port exists to remove — `HUMAN(DATA-boq-selection-sum)`.
 * **"from takeoff TS-02 …" does not render.** `boqItem` carries no takeoff
 * reference — `HUMAN(DATA-boq-takeoff-ref)`.
 */
export function LinesTable({
  projectId,
  rows,
  vendors,
  clientValue,
  canOrder,
  worked,
}: {
  projectId: string;
  rows: readonly BoqRow[];
  vendors: ReadonlyArray<readonly [string, string]>;
  /** The server's total of every line, for the foot. */
  clientValue: string;
  /** Whether this person may raise an order (the Orders module and `create_po`): the bar offers it only then (N-01). */
  canOrder: boolean;
  /** The project is still worked: a handed-over, closed or lost one takes no edit or deletion of a line, and none is drawn (CF-PRJ-09). */
  worked: boolean;
}): ReactNode {
  const router = useRouter();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [coverage, setCoverage] = useState('');
  const query = search.trim().toLowerCase();
  const visibleRows = rows.filter((row) =>
    (query === '' || `${row.section} ${row.itemNo} ${row.description}`.toLowerCase().includes(query)) &&
    (coverage === '' || coverage === orderCoverage(row)),
  );
  const ids = visibleRows.map((r) => r.id);
  const selection = useRowSelection(ids, (id) => router.push(`/projects/${projectId}/boq/${id}`));
  const selectedRows = rows.filter((r) => selection.selected.has(r.id));
  // a project no longer worked takes no order from its lines, so nothing on it is selected: no check column and no bar are
  // drawn, no row is marked selected, and the keyboard selects nothing (Space and Ctrl/Cmd+A do nothing, Shift+↑↓ moves as
  // ↑↓ do: `withoutSelection`). The rows keep their one tab stop, the arrows that move it, and Enter, which opens the line
  const selecting = worked;
  const rowKeys = (id: string, name: string): Omit<ReturnType<typeof selection.rowProps>, 'aria-selected'> => {
    const props = selection.rowProps(id, name);
    if (selecting) return props;
    const { 'aria-selected': _selected, onKeyDown, ...rest } = props;
    return { ...rest, onKeyDown: withoutSelection(onKeyDown) };
  };

  let lastSection: string | null = null;
  // one line's own order (CF-TST-04): it alone is chosen, and the drawer opens on it
  const orderLine = (id: string): void => {
    selection.clear();
    selection.toggle(id);
    setDrawerOpen(true);
  };

  return (
    <>
      <div className="work-list-controls" role="group" aria-label="Filter BOQ lines">
        <label className="field">
          <span>Find a line</span>
          <input type="search" value={search} placeholder="Item, number or trade" onChange={(event) => {
            selection.clear();
            setSearch(event.target.value);
          }} />
        </label>
        <label className="field">
          <span>Order coverage</span>
          <select value={coverage} onChange={(event) => {
            selection.clear();
            setCoverage(event.target.value);
          }}>
            <option value="">All lines</option>
            <option value="none">Unordered</option>
            <option value="partial">Partly ordered</option>
            <option value="full">Fully ordered</option>
          </select>
        </label>
        {search || coverage ? (
          <button type="button" className="btn" onClick={() => {
            selection.clear();
            setSearch('');
            setCoverage('');
          }}>Clear filters</button>
        ) : null}
        <output className="muted">{visibleRows.length} of {rows.length} lines</output>
      </div>
      {selecting ? (
        <BulkBar count={selection.selected.size} onClear={selection.clear} clearLabel="Clear selection">
          {canOrder ? (
            <button type="button" className="btn sm primary" onClick={() => setDrawerOpen(true)}>
              Raise an order
            </button>
          ) : null}
        </BulkBar>
      ) : null}
      <div className="tbl-wrap">
        <table className="tbl" aria-label="BOQ lines" data-priority="">
          <thead>
            <tr>
              {selecting ? (
                <th className="check">
                  <span className="sr-only">Select</span>
                </th>
              ) : null}
              <th className="num p3">#</th>
              <th className="p1">Item</th>
              <th className="num p2">Quantity</th>
              {/* what is on order against each line (J-04) */}
              <th className="num p3">Ordered</th>
              <th className="num p2">Client rate</th>
              {/* the firm's own figure: on screen for its people, never on paper (data-internal, O-04) */}
              <th className="num p3" data-internal="">
                Cost rate
              </th>
              <th className="num p1">Amount</th>
              <th className="p3 row-act" />
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 ? (
              <tr className="group"><td colSpan={selecting ? 9 : 8}>No BOQ lines match these filters.</td></tr>
            ) : null}
            {visibleRows.map((row) => {
              const groupHeader =
                row.section !== lastSection ? (
                  <tr className="group" key={`group-${row.section}-${row.id}`}>
                    <td colSpan={selecting ? 9 : 8}>{row.section}</td>
                  </tr>
                ) : null;
              lastSection = row.section;
              // only a table that selects marks a row selected
              const picked = selecting && selection.selected.has(row.id);
              return (
                <Fragment key={row.id}>
                  {groupHeader}
                  <tr
                    className="row-link"
                    {...(picked ? { 'aria-selected': true } : {})}
                    onClick={(event) => {
                      // a control inside the row keeps its own click: the kebab opens its menu, not the line (CF-PRJ-10), as
                      // the kit's list rows do
                      if ((event.target as HTMLElement).closest('a, button, input, label, details, summary') !== null) return;
                      router.push(`/projects/${projectId}/boq/${row.id}`);
                    }}
                    {...rowKeys(row.id, `${row.section} ${String(row.itemNo)}`)}
                  >
                    {selecting ? (
                      <td className="check" onClick={(event) => event.stopPropagation()}>
                        <input type="checkbox" aria-label={`Select ${row.section} ${String(row.itemNo)}`} checked={picked} onChange={() => selection.toggle(row.id)} />
                      </td>
                    ) : null}
                    <td className="num p3" data-p="4">{row.itemNo}</td>
                    <td className="p1" data-p="1">
                      <Link className="row-id" href={`/projects/${projectId}/boq/${row.id}`}>
                        {row.description}
                      </Link>
                      <span className="sub alt">
                        {formatQuantity(row.quantityMicros)} {row.uom} · <Money wire={row.rate} />
                      </span>
                    </td>
                    <td className="num p2" data-p="3" data-label="Quantity">
                      {formatQuantity(row.quantityMicros)} {row.uom}
                    </td>
                    <td className="num p3" data-p="3" data-label="Ordered">
                      {row.orderedMicros === '0' ? <span className="muted">None</span> : `${formatQuantity(row.orderedMicros)} ${row.uom}`}
                      {orderCoverage(row) === 'partial' ? (
                        <span className="sub"><Pill tone="warn">{formatQuantity(row.remainingMicros)} {row.uom} remaining</Pill></span>
                      ) : null}
                    </td>
                    <td className="num p2" data-p="3" data-label="Client rate">
                      <Money wire={row.rate} />
                    </td>
                    <td className="num p3" data-p="4" data-internal="">
                      {row.costRate === null ? (
                        <span className="muted" title="No cost rate yet — add one to see margin">
                          —
                        </span>
                      ) : (
                        <Money wire={row.costRate} />
                      )}
                    </td>
                    <td className="num p1" data-p="2">
                      <Money wire={row.amount} />
                    </td>
                    <td className="p3 row-act" onClick={(event) => event.stopPropagation()}>
                      {worked ? (
                        <>
                          {/* this line's own order (CF-TST-04): the drawer, with only it chosen, on a line that can be ordered:
                              costed, through BOQ approval, and with something left to order (RPT-D-15) */}
                          {canOrder && orderableLine(row) ? (
                            <button type="button" className="btn sm" onClick={() => orderLine(row.id)}>
                              Raise an order
                            </button>
                          ) : null}{' '}
                          <Link href={`/projects/${projectId}/boq/${row.id}`}>Edit</Link> <DeleteLineButton projectId={projectId} itemId={row.id} line={`${row.section} ${String(row.itemNo)}`} />
                        </>
                      ) : null}
                    </td>
                    {worked ? (
                      <RowKebab label={`${row.section} ${String(row.itemNo)}`}>
                        {canOrder && orderableLine(row) ? (
                          <button type="button" className="menu-i" onClick={() => orderLine(row.id)}>
                            Raise an order
                          </button>
                        ) : null}
                        <Link className="menu-i" href={`/projects/${projectId}/boq/${row.id}`}>
                          Edit
                        </Link>
                        <DeleteLineButton projectId={projectId} itemId={row.id} line={`${row.section} ${String(row.itemNo)}`} />
                      </RowKebab>
                    ) : null}
                  </tr>
                </Fragment>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <td colSpan={selecting ? 7 : 6}>Total client value for all BOQ lines</td>
              <td className="num">
                <MoneyExact wire={clientValue} />
              </td>
              {/* the actions column's foot: collapsed with it on paper */}
              <td className="row-act" />
            </tr>
          </tfoot>
        </table>
      </div>

      <Drawer title={`Raise an order from ${String(selectedRows.length)} ${selectedRows.length === 1 ? 'line' : 'lines'}`} sub="step 2 of 3" open={drawerOpen} onClose={() => setDrawerOpen(false)}>
        {vendors.length === 0 ? (
          <p className="muted">No active vendor is registered, so no order can be raised. Register one first.</p>
        ) : (
          <>
            <p className="ps">
              {selectedRows.length === 1 ? `Line ${selectedRows[0]?.section ?? ''} ${String(selectedRows[0]?.itemNo ?? '')}` : `Lines ${selectedRows.map((r) => `${r.section} ${String(r.itemNo)}`).join(', ')}`} — at the BOQ’s cost
              rates, never the client rate. You can change the rates on the order afterwards; they are checked against the vendor’s agreed rates there.
            </p>
            <RaiseOrderFromBoq projectId={projectId} rows={selectedRows} vendors={vendors} />
          </>
        )}
      </Drawer>
    </>
  );
}

function orderCoverage(row: BoqRow): 'none' | 'partial' | 'full' {
  if (row.orderedMicros === '0') return 'none';
  return row.remainingMicros === '0' ? 'full' : 'partial';
}
