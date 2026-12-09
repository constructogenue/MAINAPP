import { describe, expect, it } from 'vitest';
import { afterSaving, follow, holdRows } from '../lib/held-rows';

/** What a takeoff sheet's editor holds, and when it takes the page's rows (CF-PRJ-24). */

const BLANK = '';

describe('holdRows: the rows a page read, and a blank one to type into', () => {
  it('keys every row, the blank one last, and holds the version they were read at', () => {
    const held = holdRows(['Gypsum ceiling', 'Skirting'], 3, BLANK);
    expect(held.items).toEqual([
      { key: 0, row: 'Gypsum ceiling' },
      { key: 1, row: 'Skirting' },
      { key: 2, row: BLANK },
    ]);
    expect(held.version).toBe(3);
    expect(held.next).toBe(3);
    expect(held.saved).toBe(false);
  });
});

describe('follow: the page read again', () => {
  const typed = { ...holdRows(['Gypsum ceiling'], 3, BLANK), items: [{ key: 0, row: 'Gypsum ceiling, 120 sqm' }, { key: 1, row: 'Typed, not saved' }] };

  it('after a refusal (someone else saved first) keeps the rows as typed and the version they were typed over', () => {
    const after = follow(typed, { rows: ['Their ceiling'], version: 4 }, BLANK);
    expect(after).toBe(typed);
    expect(after.version).toBe(3);
  });

  it('after its own save, once the page shows the saved version, takes the page rows under keys never used', () => {
    const saved = afterSaving(typed);
    const after = follow(saved, { rows: ['Gypsum ceiling, 120 sqm', 'Typed, not saved'], version: 4 }, BLANK);
    expect(after.version).toBe(4);
    expect(after.saved).toBe(false);
    expect(after.items.map((i) => i.row)).toEqual(['Gypsum ceiling, 120 sqm', 'Typed, not saved', BLANK]);
    expect(after.items.map((i) => i.key)).toEqual([typed.next, typed.next + 1, typed.next + 2]);
    expect(after.next).toBe(typed.next + 3);
  });

  it('takes them whichever arrives first: the answer before the rows waits, and rows before the answer wait', () => {
    // the answer first: the page still shows the version held, so nothing is taken yet
    const answered = afterSaving(typed);
    expect(follow(answered, { rows: ['Gypsum ceiling'], version: 3 }, BLANK)).toBe(answered);
    expect(follow(answered, { rows: ['Saved'], version: 4 }, BLANK).version).toBe(4);
    // the rows first: not taken until the answer says the save succeeded
    const page = { rows: ['Saved'], version: 4 };
    expect(follow(typed, page, BLANK)).toBe(typed);
    expect(follow(afterSaving(typed), page, BLANK).items.map((i) => i.row)).toEqual(['Saved', BLANK]);
  });

  it('marks a save once, returning the same object when it is already marked', () => {
    const saved = afterSaving(typed);
    expect(afterSaving(saved)).toBe(saved);
  });
});
