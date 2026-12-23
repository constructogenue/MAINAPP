import type { ReactNode } from 'react';
import { HrmsShell } from '../components/hrms-shell';

export const dynamic = 'force-dynamic';

export default function MeLayout({ children }: { children: ReactNode }): ReactNode {
  return <HrmsShell active="me">{children}</HrmsShell>;
}
