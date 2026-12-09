import type { KeyboardEvent } from 'react';

/**
 * A row's keys on a table that selects nothing (the BOQ of a project no longer worked, CF-PRJ-09): the kit's `rowProps`
 * handler (`useRowSelection`) with its selection gestures taken out. Space and Ctrl/Cmd+A reach it no more; Shift+↑↓, which
 * extends a run there, reaches it as the plain ↑↓, so focus still moves a row and the roving tab stop moves with it (the kit
 * keeps which row holds it, and only its own move changes that). Every other key reaches it as it was pressed.
 */
export function withoutSelection<E extends Element>(onKeyDown: (event: KeyboardEvent<E>) => void): (event: KeyboardEvent<E>) => void {
  return (event) => {
    if (event.key === ' ' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a')) return;
    if (event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      // the same event, read with Shift up: what it does (preventDefault, the native event) is still the event's own
      onKeyDown(Object.create(event, { shiftKey: { value: false } }) as KeyboardEvent<E>);
      return;
    }
    onKeyDown(event);
  };
}
