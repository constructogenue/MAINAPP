'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Notice } from '@cog/design-system';
import { EXPORT_WHY_ATTRIBUTES, EXPORT_WHY_COOKIE } from './export-words';

/** What an export that did not leave says, in words, by the code the export route put in the address. */
export function exportRefusal(code: string): string {
  switch (code) {
    case 'unreachable':
      return 'The service did not answer, so nothing was exported. Try again in a moment.';
    case 'too-many':
      return 'This list is too long to export in one file. Narrow the filters and export again.';
    case 'no-export':
      return 'You cannot export lists. It needs the “Export data” permission.';
    case 'no-analytics':
      return 'You cannot export this report. It needs the “See analytics” permission.';
    case 'FORBIDDEN':
      return 'You are not allowed to export this list.';
    case 'NOT_FOUND':
      return 'There is nothing to export here: the record or the list was not found.';
    case 'RATE_LIMITED':
      return 'Too many exports were asked for in a short time. Wait a minute and try again.';
    default:
      return 'The export was refused.';
  }
}

/** The server's sentence the export route left, read once and cleared; `null` when there is none. */
function takeWhy(): string | null {
  const prefix = `${EXPORT_WHY_COOKIE}=`;
  const found = document.cookie.split('; ').find((part) => part.startsWith(prefix));
  if (found === undefined) return null;
  document.cookie = `${EXPORT_WHY_COOKIE}=; ${EXPORT_WHY_ATTRIBUTES}; Max-Age=0`;
  try {
    return decodeURIComponent(found.slice(prefix.length));
  } catch {
    return null;
  }
}

/**
 * The page an export was started from, drawing why it did not leave (CF-MNY-12). The export route answers a refusal with a
 * 303 back to that page and `?export=<code>`, and leaves the server's own sentence, where there is one, in a cookie for a
 * minute; this reads both, draws them once, and takes the code out of the address so a reload does not say it again. Only
 * the code comes from the address, and it is only ever looked up: words in an address are anybody's to write.
 *
 * The shell stays mounted from page to page, and so does this: what it shows is said on the page the export came from and
 * goes when the person moves to another, or to the same list with other filters (a new query on the same path), so it is
 * neither carried onto what they look at next nor drawn again on coming back.
 */
export function ExportRefused(): ReactNode {
  const params = useSearchParams();
  const pathname = usePathname();
  const code = params.get('export');
  // the page it is said on: the path and the query without the code. The effect below takes the code out of the address,
  // which is not a new page; any other change of the query is
  const rest = new URLSearchParams(params.toString());
  rest.delete('export');
  const here = `${pathname}?${rest.toString()}`;
  const [shown, setShown] = useState<{ code: string; why: string | null; page: string } | null>(null);
  // the code whose sentence was taken. The cookie is read once per refusal: React runs an effect twice on mounting in
  // development (Strict Mode), and the second read found the cookie already cleared and drew the code's generic words over
  // the server's sentence. Let go when the code leaves the address, so the next refusal, even with the same code, is read
  const taken = useRef<string | null>(null);
  // cleared while the new page is drawn, before its own effects run: a refusal that sends the person to another page is
  // set by the effect below after this, never raced by it
  if (shown !== null && shown.page !== here) setShown(null);
  useEffect(() => {
    if (code === null) {
      taken.current = null;
      return;
    }
    if (taken.current !== code) {
      taken.current = code;
      setShown({ code, why: takeWhy(), page: here });
    }
    const next = new URLSearchParams(window.location.search);
    next.delete('export');
    const query = next.toString();
    window.history.replaceState(window.history.state, '', `${pathname}${query === '' ? '' : `?${query}`}${window.location.hash}`);
  }, [code, pathname, here]);
  if (shown === null || shown.page !== here) return null;
  return (
    <Notice tone="bad" title="The export did not leave">
      {shown.why !== null && shown.why !== '' ? shown.why : exportRefusal(shown.code)}
    </Notice>
  );
}
