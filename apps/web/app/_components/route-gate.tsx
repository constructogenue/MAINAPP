'use client';

import type { ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { matchRoute, outOfReach, type Entitled } from '../../lib/routes';
import { OutOfReach } from './out-of-reach';

/**
 * The screen, or what stands in for it when it is outside the person's role (N-01).
 */
export function RouteGate({ entitled, read, children }: { entitled: Entitled; read: boolean; children: ReactNode }): ReactNode {
  const rule = matchRoute(usePathname());
  const reach = rule === undefined || !read ? null : outOfReach(rule, entitled);
  if (rule !== undefined && (reach === 'module' || reach === 'action')) return <OutOfReach rule={rule} reason={reach} />;
  return children;
}
