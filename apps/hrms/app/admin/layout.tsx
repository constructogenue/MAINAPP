import type { ReactNode } from 'react';
import { HrmsShell } from '../components/hrms-shell';

export const dynamic = 'force-dynamic';

export default function AdminLayout({ children }: { children: ReactNode }): ReactNode {
  return (
    <HrmsShell active="admin" requireAdmin>
      {children}
    </HrmsShell>
  );
}
