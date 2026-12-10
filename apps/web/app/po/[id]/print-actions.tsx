'use client';

import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';

export function PrintActions({ backHref }: { backHref: string }): ReactNode {
  const router = useRouter();
  return (
    <div className="po-action-bar">
      <div>
        <p className="po-action-title">Purchase Order Print Preview</p>
        <p className="po-action-sub">Use Print PO / Save PDF (or Ctrl+P) to print or save as a PDF.</p>
      </div>
      <div className="po-action-btns">
        <button
          type="button"
          className="btn"
          onClick={() => {
            if (window.opener) window.close();
            else router.push(backHref);
          }}
        >
          Close
        </button>
        <button type="button" className="btn primary" onClick={() => window.print()}>
          Print PO / Save PDF
        </button>
      </div>
    </div>
  );
}
