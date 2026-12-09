'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState, type RefObject } from 'react';

/**
 * A drawer that the address can ask for: `?new=1`, which is what the "+" beside a page's title and the top bar's
 * quick-create both send (CF-CRM-13). Two instances of one drawer can be on a page (the header's button and an empty
 * list's); only the first in the document answers the address, or two panels would open on one request.
 *
 * Opening from the address puts focus in the panel's first field, as a person who pressed the button and clicked into it
 * would; closing takes `new` out of the address, so the same "+" asks again and a reload does not re-open it.
 */
export function useOpenedByAddress(button: RefObject<HTMLElement | null>, opens: string): readonly [boolean, (open: boolean) => void] {
  const params = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();
  const asked = params.get('new') !== null;
  const [open, setOpen] = useState(false);
  const [fromAddress, setFromAddress] = useState(false);

  useEffect(() => {
    if (!asked) return;
    const first = document.querySelector(`[data-opens="${opens}"]`);
    if (first === null || first !== button.current) return;
    setFromAddress(true);
    setOpen(true);
  }, [asked, button, opens]);

  // after the drawer's own effect, which takes focus to the panel
  useEffect(() => {
    if (!open || !fromAddress) return;
    document.querySelector<HTMLElement>('.drawer .drawer-b :is(input:not([type="hidden"]):not([disabled]), select, textarea)')?.focus();
  }, [open, fromAddress]);

  const set = useCallback(
    (next: boolean): void => {
      setOpen(next);
      if (next || !asked) return;
      const rest = new URLSearchParams(params.toString());
      rest.delete('new');
      const qs = rest.toString();
      router.replace(qs === '' ? pathname : `${pathname}?${qs}`, { scroll: false });
    },
    [asked, params, pathname, router],
  );
  return [open, set];
}
