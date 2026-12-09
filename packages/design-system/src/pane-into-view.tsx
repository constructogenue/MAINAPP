'use client';

import { useEffect, useRef, type ReactNode } from 'react';

/**
 * A record's pane, brought into view where it takes the screen, and closed by Escape (N-20).
 *
 * Beside its list the pane is on screen already. Where the list is not drawn beside it (a phone, and a tablet's width,
 * `@container (width < 760px)`), the pane sits below the page's header and figures, and opening a record from a row
 * left it out of view: the page went to the top, and the record the person tapped was somewhere below. Once per record
 * (`record`), when the pane is the screen and is not in view, it is scrolled to the top of the window.
 *
 * Escape closes the record, as its Close does, and takes it out of the address: not while the person is typing in a
 * field, where Escape belongs to the field, nor while a menu, a dialog or a drawer is open, which Escape closes first.
 */
export function PaneIntoView({ record }: { record: string }): ReactNode {
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const pane = mark.current?.closest('.pane');
    const list = pane?.parentElement?.querySelector(':scope > .lv-list');
    if (!(pane instanceof HTMLElement)) return;
    // beside a list that is drawn, the pane is in view as it is
    if (list instanceof HTMLElement && getComputedStyle(list).display !== 'none') return;
    const at = pane.getBoundingClientRect();
    if (at.top < 0 || at.top > window.innerHeight * 0.5) pane.scrollIntoView({ block: 'start' });
  }, [record]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]') !== null) return;
      // an open menu or filter (a `details` holding a popup), a dialog or a drawer has Escape first: one that is drawn,
      // since a closed filter keeps its `role="dialog"` popup in the page
      const opened = document.querySelectorAll('details[open] > .popup, dialog[open], [role="dialog"], [role="alertdialog"]');
      if (Array.from(opened).some((el) => el.getClientRects().length > 0)) return;
      // nor while a menu the bar opened (its trigger says so) or the phone's navigation is open: Escape closes those first
      if (document.querySelector('[aria-haspopup][aria-expanded="true"], [data-menu="open"]') !== null) return;
      // the pane's Close, which navigates in place (`RecordPane` draws it as a `Link`)
      const close = mark.current?.closest('.pane')?.querySelector('a[aria-label="Close the record"]');
      if (close instanceof HTMLAnchorElement) {
        event.preventDefault();
        close.click();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  return <span ref={mark} hidden />;
}
