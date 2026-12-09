'use client';

import type { ReactNode } from 'react';
import { Empty } from './empty.js';
import { Icon } from './sprite.js';

/**
 * What an app's `error.tsx` draws: something threw while a page was being made.
 * The design's "Something went wrong" (`docs/design/12-states-roles.html`), with
 * a way back into the product, in place of Next's own page and its dead end
 * (RPT-F-2).
 *
 * `digest` is what the server logged the error under; the message itself is not
 * shown, as a production build does not send it.
 */
export function CrashState({
  digest,
  reset,
  home,
}: {
  digest?: string;
  reset: () => void;
  home: { href: string; label: string };
}): ReactNode {
  return (
    <Empty
      illustration="error"
      title="Something went wrong on our side"
      heading
      size="narrow"
      secondaryAction={
        <a className="btn" href={home.href}>
          {home.label}
        </a>
      }
      action={
        <button type="button" className="btn primary" onClick={reset}>
          <Icon name="refresh" />
          Try again
        </button>
      }
      {...(digest === undefined ? {} : { tertiaryAction: <span className="muted">Reference {digest}</span> })}
    >
      Anything you were saving may not have been saved. Try again; if it happens twice, quote the reference to us.
    </Empty>
  );
}
