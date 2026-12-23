import type { ReactNode } from 'react';
import { HrmsShell } from '../components/hrms-shell';

export const dynamic = 'force-dynamic';

export default function NotificationsLayout({ children }: { children: ReactNode }): ReactNode {
  return <HrmsShell active="notifications">{children}</HrmsShell>;
}
