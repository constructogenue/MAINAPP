'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { noteOpenedInBrowser, type Opened } from '../actions/opened';

/**
 * Notes, once the page is on the screen, that this record was opened (CF-RG-10). An effect, so it runs only in a browser
 * that shows the page: not for a prefetch, which renders the page's server parts and never mounts them. Once per record: a
 * redraw of the same record is not another opening, so the effect follows the record's kind and id, and reads the rest
 * (its title, which a rename may change) as it is then.
 */
export function NoteOpened(opened: Opened): ReactNode {
  const latest = useRef(opened);
  latest.current = opened;
  const { kind, id } = opened;
  useEffect(() => {
    void noteOpenedInBrowser(latest.current).catch(() => undefined);
  }, [kind, id]);
  return null;
}
