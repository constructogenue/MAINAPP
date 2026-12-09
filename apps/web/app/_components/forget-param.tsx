'use client';

import { useEffect, type ReactNode } from 'react';

/**
 * Takes a one-time answer out of the address once the page has drawn it (`?removed=1`): the answer stays on the screen, and a
 * reload shows the page as it is, not the answer again. Draws nothing.
 */
export function ForgetParam({ name }: { name: string }): ReactNode {
  useEffect(() => {
    const next = new URLSearchParams(window.location.search);
    if (!next.has(name)) return;
    next.delete(name);
    const query = next.toString();
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${query === '' ? '' : `?${query}`}${window.location.hash}`);
  }, [name]);
  return null;
}
