import type { ReactNode } from 'react';
import { PageHeader, Skeleton } from '@cog/design-system';

export default function ClientsLoading(): ReactNode {
  return (
    <>
      <PageHeader crumbs={[{ href: '/clients', label: 'Clients' }]} title="Clients" />
      <Skeleton columns={[{ label: 'Client' }, { label: 'Contact' }, { label: 'Projects' }, { label: 'Contract' }]} />
    </>
  );
}
