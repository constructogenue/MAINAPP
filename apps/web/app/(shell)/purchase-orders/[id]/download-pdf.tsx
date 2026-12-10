'use client';

import type { ReactNode } from 'react';

/**
 * A press that makes a file, in the design's words (`07-buying.html`).
 *
 * Not a form. `form-action 'self'` holds through a redirect too, so a form whose answer is the 303 to storage
 * is refused by the browser and the press does nothing. A navigation is not under that rule, and the route's
 * other answers come back to the order page, which says what happened.
 */
export function DownloadPdf({ href, printHref }: { href: string; printHref?: string }): ReactNode {
  return (
    <div className="row">
      <button
        type="button"
        className="btn primary"
        onClick={() => (printHref ? window.open(printHref, '_blank', 'noopener,noreferrer') : window.print())}
      >
        Print / Save PO PDF
      </button>
      <button type="button" className="btn" onClick={() => window.location.assign(href)}>
        Download archived PDF
      </button>
    </div>
  );
}
