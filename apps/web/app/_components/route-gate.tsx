'use client';

import { useEffect, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { matchRoute, outOfReach, type Entitled } from '../../lib/routes';
import { OutOfReach } from './out-of-reach';

/**
 * The screen, or what stands in for it when it is outside the person's role (N-01).
 *
 * A client component because it must rule on the path being shown, and only a client component sees that path on
 * every navigation: the shell layout is not re-rendered when a link moves between pages beneath it, so a ruling made
 * there stays on screen for the next page (T-BOQ-003, full run of 2026-11-04: a designer refused the project overview
 * kept "Not here" after following the menu to a BOQ they hold). The grants come from the layout, read once on the
 * server per session; the server refuses the screen's data on its own (`route-grants.ts`), so this decides only what
 * is drawn. `read` is false when the grants could not be read, and an unreachable API is then the page's to report.
 */
export function RouteGate({ entitled, read, children }: { entitled: Entitled; read: boolean; children: ReactNode }): ReactNode {
  const pathname = usePathname();
  const router = useRouter();
  const rule = matchRoute(pathname);
  const reach = rule === undefined || !read ? null : outOfReach(rule, entitled);
  // An HRMS-only employee or HR Manager (no dashboard/ERP module) landing on `/` or clicking the home logo
  // is redirected straight to `/hrms` (if they hold the `hrms` module) or `/my-hrms` (self-service).
  const targetHome = entitled.modules.includes('hrms') ? '/hrms' : '/my-hrms';
  const redirectToHrms = pathname === '/' && read && reach === 'module';
  useEffect(() => {
    if (redirectToHrms) router.replace(targetHome);
  }, [redirectToHrms, router, targetHome]);
  if (redirectToHrms) return null;
  // a tenant's optional workflow switched off is the page's own answer (not found), so only module and action rule here
  if (rule !== undefined && (reach === 'module' || reach === 'action')) return <OutOfReach rule={rule} reason={reach} />;
  return children;
}
