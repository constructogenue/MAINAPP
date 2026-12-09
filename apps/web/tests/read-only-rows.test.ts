import type { KeyboardEvent } from 'react';
import { describe, expect, it } from 'vitest';
import { withoutSelection } from '../lib/read-only-rows';

type RowEvent = KeyboardEvent<HTMLTableRowElement>;

/**
 * A key pressed on a row, shaped as React's synthetic event is: the keys and modifiers as its own properties, the browser's
 * event as `nativeEvent`, and `preventDefault` on its prototype, passing to `this.nativeEvent`.
 */
function press(key: string, mods: { shift?: boolean; ctrl?: boolean; meta?: boolean } = {}): RowEvent & { nativeEvent: { defaultPrevented: boolean } } {
  const proto = {
    preventDefault(this: { nativeEvent: { preventDefault(): void } }) {
      this.nativeEvent.preventDefault();
    },
  };
  const nativeEvent = {
    defaultPrevented: false,
    preventDefault(this: { defaultPrevented: boolean }) {
      this.defaultPrevented = true;
    },
  };
  return Object.assign(Object.create(proto) as object, {
    key,
    shiftKey: mods.shift ?? false,
    ctrlKey: mods.ctrl ?? false,
    metaKey: mods.meta ?? false,
    nativeEvent,
  }) as RowEvent & { nativeEvent: { defaultPrevented: boolean } };
}

/** What the kit's handler was handed: the key, and whether Shift was down, which is what extends a run there. */
function kit(): { seen: Array<{ key: string; shift: boolean }>; handler: (event: RowEvent) => void } {
  const seen: Array<{ key: string; shift: boolean }> = [];
  return {
    seen,
    handler: (event) => {
      seen.push({ key: event.key, shift: event.shiftKey });
      if (event.key.startsWith('Arrow')) event.preventDefault();
    },
  };
}

describe('withoutSelection: the keys of a BOQ that selects nothing (CF-PRJ-09)', () => {
  it('never hands the kit Space or Ctrl/Cmd+A, which select', () => {
    const { seen, handler } = kit();
    const keys = withoutSelection(handler);
    keys(press(' '));
    keys(press('a', { ctrl: true }));
    keys(press('A', { meta: true }));
    expect(seen).toEqual([]);
  });

  it('hands Shift+↑↓ over as the plain move, so focus moves and nothing is extended', () => {
    const { seen, handler } = kit();
    const keys = withoutSelection(handler);
    const down = press('ArrowDown', { shift: true });
    keys(down);
    keys(press('ArrowUp', { shift: true }));
    expect(seen).toEqual([
      { key: 'ArrowDown', shift: false },
      { key: 'ArrowUp', shift: false },
    ]);
    // the kit's preventDefault still reaches the event the browser holds, and the pressed event itself is left as it was
    expect(down.nativeEvent.defaultPrevented).toBe(true);
    expect(down.shiftKey).toBe(true);
  });

  it('hands every other key over as it was pressed', () => {
    const { seen, handler } = kit();
    const keys = withoutSelection(handler);
    keys(press('ArrowDown'));
    keys(press('Enter'));
    keys(press('Escape'));
    keys(press('Tab', { shift: true }));
    expect(seen).toEqual([
      { key: 'ArrowDown', shift: false },
      { key: 'Enter', shift: false },
      { key: 'Escape', shift: false },
      { key: 'Tab', shift: true },
    ]);
  });
});
