'use client';

import { useEffect, useId, useRef, type ReactNode } from 'react';

/**
 * A side panel on `--elevated`, for a step in a flow — raising an order,
 * handing over a lead. Not a modal built from scratch each time a screen
 * needs one.
 *
 * `role="dialog"` and `aria-modal` are on the panel itself; `aria-labelledby`
 * points at the rendered title rather than duplicating it into an
 * `aria-label`, so the visible heading and the accessible name can never
 * drift apart. Opening moves focus into the panel; closing — by Esc, by the
 * close button, or by a click on the scrim — returns it to whatever had
 * focus before the drawer opened, so the caller does not have to track that
 * itself. No animation logic lives here: the slide-in is CSS, and
 * `prefers-reduced-motion` already turns every animation and transition off
 * for the whole package (`styles.css`).
 */
export function Drawer({
  title,
  sub,
  open,
  onClose,
  children,
  footer,
  wide = false,
}: {
  title: string;
  sub?: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}): ReactNode {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  // the latest `onClose`, read by the key handler: a caller's `() => setOpen(false)` is a new function on every render, and an
  // effect that depended on it ran again, sent focus back to the opener and then to the panel, over whatever a caller had
  // focused inside it (the first field of a drawer the address opened, CF-CRM-13)
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();

    function onKeyDown(event: KeyboardEvent): void {
      const panel = panelRef.current;
      if (!panel || event.defaultPrevented || !panel.contains(document.activeElement)) return;
      if (event.key === 'Tab') {
        const controls = Array.from(panel.querySelectorAll<HTMLElement>(
          'a[href], button, input, textarea, select, [tabindex]',
        )).filter((el) => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length > 0);
        const first = controls[0] ?? panel;
        const last = controls[controls.length - 1] ?? panel;
        if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRef.current();
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      openerRef.current?.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="drawer-layer">
      <div className="scrim" aria-hidden="true" onClick={onClose} />
      <div ref={panelRef} className={wide ? 'drawer drawer-wide' : 'drawer'} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <div className="drawer-h">
          <div>
            <h5 id={titleId} className="ct">
              {title}
            </h5>
            {sub === undefined ? null : <p className="ps">{sub}</p>}
          </div>
          <button type="button" className="btn icon ghost" aria-label="Close" onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <div className="drawer-b">{children}</div>
        {footer === undefined ? null : <div className="drawer-f">{footer}</div>}
      </div>
    </div>
  );
}
