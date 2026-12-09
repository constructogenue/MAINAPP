'use client';

import '@cog/design-system/styles.css';
import { useRouter } from 'next/navigation';
import { startTransition, type ReactNode } from 'react';

/** A throw in the root layout itself, which `error.tsx` is inside of: it draws its own document (RPT-F-2). */
export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }): ReactNode {
  const router = useRouter();
  return (
    <html lang="en">
      <body>
        <main className="page">
          <div className="empty narrow">
            <h1 className="es-h">Something went wrong on our side</h1>
            <p>Anything you were saving may not have been saved. Try again; if it happens twice, quote the reference to us.</p>
            <div className="actions">
              <a className="btn" href="/">
                Go back in
              </a>
              {/* the page again from the server, as what threw is there */}
              <button
                type="button"
                className="btn primary"
                onClick={() =>
                  startTransition(() => {
                    router.refresh();
                    reset();
                  })
                }
              >
                Try again
              </button>
            </div>
            {error.digest === undefined ? null : <p className="es-t muted">Reference {error.digest}</p>}
          </div>
        </main>
      </body>
    </html>
  );
}
