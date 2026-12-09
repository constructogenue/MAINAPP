import type { ReactNode } from 'react';
import { PageHeader, Skeleton } from '@cog/design-system';

export default function ScheduleLoading(): ReactNode {
  return (
    <>
      <PageHeader crumbs={[{ href: '/projects', label: 'Projects' }]} title="Project schedule" />
      <Skeleton columns={[{ label: 'Task' }, { label: 'Trade' }, { label: 'Planned' }, { label: 'Status' }]} />
    </>
  );
}
