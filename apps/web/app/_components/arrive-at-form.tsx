'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, type ReactNode } from 'react';

/**
 * The form a page keeps for what its address asks for, by the page's path with any `/projects/<id>` taken off (the
 * project's own pages hold the same forms): the card the "+" beside a title and the top bar's quick-create both name.
 */
const FORM_OF: Readonly<Record<string, string>> = {
  '/projects': 'new-project',
  '/purchase-orders': 'raise-order',
  '/orders': 'raise-order',
  '/documents': 'register',
  '/vendors': 'register-vendor',
  '/vendors/rate-contracts': 'agree-rate',
  '/site-reports': 'record',
  '/money/client-billing': 'raise',
  '/client-billing': 'raise',
  '/change-orders': 'raise',
  '/money/payments': 'pay-a-bill',
  '/boq': 'add-line',
};

/** The first thing a person types in, in a form. */
const FIRST_FIELD = 'input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled])';

/**
 * Brings a person to the form they asked for (CF-RG-18). A quick-create item or a "+" opens a page at `?new=…`, which
 * drew the form somewhere below the list with nothing focused: the page opened at its top. Now the form is scrolled to
 * the top of the window and its first field takes focus. The inventory page's own buttons (`?do=receive#receive`) get the
 * same. A page that draws no such form, or draws it as a drawer (`NewLeadDrawer`), is left alone.
 */
export function ArriveAtForm(): ReactNode {
  const pathname = usePathname();
  const params = useSearchParams();
  const asked = params.get('new');
  const doing = params.get('do');
  useEffect(() => {
    if (asked === null && doing === null) return;
    const path = pathname.replace(/^\/projects\/[^/]+/, '');
    const id =
      path === '/inventory'
        ? (doing ?? 'receive')
        : path === '/projects' && asked === 'variation'
          ? 'raise'
          : path === '/site-reports' && asked === 'issue'
            ? 'raise-issue'
            : FORM_OF[path];
    if (id === undefined) return;
    // The page's own streaming (a `loading.tsx` above it) commits after the address does, so the form may not be there yet:
    // watch the document until it is (or five seconds pass), then scroll and focus once, after the navigation's own scroll.
    let done = false;
    let frame = 0;
    const arrive = (): boolean => {
      const form = document.getElementById(id);
      if (form === null) return false;
      done = true;
      observer.disconnect();
      frame = requestAnimationFrame(() => {
        form.scrollIntoView({ block: 'start' });
        form.querySelector<HTMLElement>(FIRST_FIELD)?.focus({ preventScroll: true });
      });
      return true;
    };
    const observer = new MutationObserver(() => {
      arrive();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const giveUp = window.setTimeout(() => observer.disconnect(), 5000);
    arrive();
    return () => {
      observer.disconnect();
      window.clearTimeout(giveUp);
      if (done) cancelAnimationFrame(frame);
    };
  }, [pathname, asked, doing]);
  return null;
}
