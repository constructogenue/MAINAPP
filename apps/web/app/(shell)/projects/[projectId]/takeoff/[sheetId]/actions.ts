'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { MoneyInputError, parsePercentToBasisPoints, parseQuantityToParts, parseRupeesToWire } from '@cog/money';
import { apiAsCaller } from '../../../../../../lib/api';
import { rereadOnConflict } from '../../../../../../lib/conflict';
import { failed, load, refused, succeeded, text, wholeOrNull, type ActionState } from '@cog/design-system';

/**
 * Save a sheet's items, as a set (CF-PRJ-24): the rows on the page, in their order, replace what was there. A row left
 * wholly empty is skipped, so the blank row the editor offers does not refuse the save. Rates are never derived: an empty
 * rate is absent (TAKE-01).
 */
export async function saveSheetItems(projectId: string, sheetId: string, _previous: ActionState, form: FormData): Promise<ActionState> {
  // how many rows the page drew, read as every typed count is (never Number())
  const rows = wholeOrNull(text(form, 'rows'));
  // the editor's blank row is drawn, not saved: the cap below is on the items, and this only bounds the loop
  if (rows === null || rows > 4000) return failed('The sheet could not be read. Reload it and try again.');

  const items = [];
  for (let at = 0; at < rows; at += 1) {
    const field = (name: string): string => text(form, `items.${String(at)}.${name}`).trim();
    const description = field('description');
    const uom = field('uom');
    const quantity = field('quantity');
    const typed = [description, field('category'), uom, quantity, field('wastage'), field('costRate'), field('clientRate')];
    if (typed.every((value) => value === '')) continue;
    const line = `Row ${String(at + 1)}`;
    if (description === '') return failed(`${line}: a description is required.`);
    if (uom === '') return failed(`${line}: a unit is required.`);
    if (quantity === '') return failed(`${line}: a quantity is required.`);
    try {
      const parts = parseQuantityToParts(quantity, `${line} quantity`);
      const wastage = field('wastage');
      const costRate = field('costRate');
      const clientRate = field('clientRate');
      const geometry = field('geometry');
      items.push({
        description,
        category: field('category'),
        uom,
        ...parts,
        ...(wastage === '' ? {} : { wastageBp: parsePercentToBasisPoints(wastage, `${line} wastage`) }),
        ...(costRate === '' ? {} : { costRate: parseRupeesToWire(costRate, `${line} cost rate`) }),
        ...(clientRate === '' ? {} : { clientRate: parseRupeesToWire(clientRate, `${line} client rate`) }),
        // the drawing's geometry, carried through unchanged: this page does not draw it, and a save of the set must not drop it
        geometry: geometry === '' ? [] : (JSON.parse(geometry) as unknown[]),
      });
    } catch (error) {
      if (error instanceof MoneyInputError) return failed(error.message);
      if (error instanceof SyntaxError) return failed('The sheet could not be read. Reload it and try again.');
      throw error;
    }
  }

  const expectedVersion = wholeOrNull(text(form, 'expectedVersion'));
  if (expectedVersion === null || expectedVersion < 1) return failed('This page lost track of the sheet it showed. Reload it.');
  if (items.length > 2000) return failed('A sheet holds at most 2,000 items. Split it into two sheets.');
  const result = await load(await apiAsCaller(), API_ROUTES.saveTakeoffItems, { params: { projectId, sheetId }, body: { items, expectedVersion } });
  if (result.kind !== 'ok') {
    // the sheet moved since this page read it: the page reads it again, so its totals are the sheet's as it is now. The editor
    // keeps the refusal, the rows as typed and the version they were typed over (`lib/held-rows.ts`): the refusal says to
    // reload, and a retry before that is refused again rather than writing those rows over the other save
    rereadOnConflict(result, `/projects/${projectId}/takeoff/${sheetId}`);
    return refused(result);
  }
  revalidatePath(`/projects/${projectId}/takeoff/${sheetId}`);
  return succeeded(items.length === 1 ? 'Saved 1 item.' : `Saved ${String(items.length)} items.`);
}
