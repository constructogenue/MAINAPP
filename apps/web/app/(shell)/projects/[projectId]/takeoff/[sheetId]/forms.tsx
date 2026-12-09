'use client';

import { useState, type ReactNode } from 'react';
import { Form, type ActionState } from '@cog/design-system';
import { afterSaving, follow, holdRows } from '../../../../../../lib/held-rows';
import { saveSheetItems } from './actions';

/** One row of the editor, as text the person reads and types: quantities, percents and rupees as they are written. */
export interface ItemRow {
  readonly description: string;
  readonly category: string;
  readonly uom: string;
  readonly quantity: string;
  readonly wastage: string;
  readonly costRate: string;
  readonly clientRate: string;
  /** The drawing's geometry, as JSON, carried through unchanged. */
  readonly geometry: string;
}

const BLANK: ItemRow = { description: '', category: '', uom: '', quantity: '', wastage: '', costRate: '', clientRate: '', geometry: '' };

/**
 * A sheet's items, typed and saved as a set (CF-PRJ-24). Rows keep the order they are written in; Remove takes a row off
 * before the save, and Add a row gives a blank one. A blank row is not saved.
 *
 * The page's rows are what the editor opens with, and what it takes after one of its own saves has succeeded
 * (`lib/held-rows.ts`). A refusal leaves the rows as typed and the refusal on the form: one because someone else saved
 * the sheet first says to reload it, and the editor keeps the version its rows were read at, so pressing Save again is
 * refused the same way rather than writing those rows over the other save.
 */
export function SheetItemsEditor({ projectId, sheetId, version, rows }: { projectId: string; sheetId: string; version: number; rows: readonly ItemRow[] }): ReactNode {
  // each row keeps its own key, so removing one does not move what was typed into its neighbour
  const [held, setHeld] = useState(() => holdRows(rows, version, BLANK));
  const current = follow(held, { rows, version }, BLANK);
  if (current !== held) setHeld(current);
  const { items } = current;
  const save = async (previous: ActionState, form: FormData): Promise<ActionState> => {
    const answer = await saveSheetItems(projectId, sheetId, previous, form);
    if (answer.ok !== null) setHeld(afterSaving);
    return answer;
  };
  return (
    <Form action={save} submitLabel="Save the sheet" pendingLabel="Saving…">
      <input type="hidden" name="rows" value={String(items.length)} />
      {/* the version the rows were read at: a save replaces the whole set, so one typed over an older set is refused */}
      <input type="hidden" name="expectedVersion" value={String(current.version)} />
      <div className="tbl-wrap">
        <table className="tbl">
          <thead>
            <tr>
              <th>Description</th>
              <th>Category</th>
              <th>Unit</th>
              <th className="num">Quantity</th>
              <th className="num">Wastage %</th>
              <th className="num">Cost rate</th>
              <th className="num">Client rate</th>
              <th aria-label="Remove a row" />
            </tr>
          </thead>
          <tbody>
            {items.map(({ key, row }, at) => {
              const name = (field: string): string => `items.${String(at)}.${field}`;
              const label = (field: string): string => `Row ${String(at + 1)} ${field}`;
              return (
                <tr key={key}>
                  <td>
                    <input name={name('description')} aria-label={label('description')} defaultValue={row.description} maxLength={500} />
                  </td>
                  <td>
                    <input name={name('category')} aria-label={label('category')} defaultValue={row.category} maxLength={120} />
                  </td>
                  <td>
                    <input name={name('uom')} aria-label={label('unit')} defaultValue={row.uom} maxLength={24} placeholder="sqm" />
                  </td>
                  <td className="num">
                    <input name={name('quantity')} aria-label={label('quantity')} defaultValue={row.quantity} inputMode="decimal" />
                  </td>
                  <td className="num">
                    <input name={name('wastage')} aria-label={label('wastage %')} defaultValue={row.wastage} inputMode="decimal" />
                  </td>
                  <td className="num">
                    <input name={name('costRate')} aria-label={label('cost rate')} defaultValue={row.costRate} inputMode="decimal" />
                  </td>
                  <td className="num">
                    <input name={name('clientRate')} aria-label={label('client rate')} defaultValue={row.clientRate} inputMode="decimal" />
                    <input type="hidden" name={name('geometry')} value={row.geometry} />
                  </td>
                  <td>
                    <button type="button" className="btn ghost sm" onClick={() => setHeld((h) => ({ ...h, items: h.items.filter((item) => item.key !== key) }))}>
                      Remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p>
        <button
          type="button"
          className="btn sm"
          onClick={() => setHeld((h) => ({ ...h, items: [...h.items, { key: h.next, row: BLANK }], next: h.next + 1 }))}
        >
          Add a row
        </button>
      </p>
      <p className="hint u-m0">
        Leave a rate empty when it is not known: an empty rate is not zero, and the totals say which items have none.
      </p>
    </Form>
  );
}
