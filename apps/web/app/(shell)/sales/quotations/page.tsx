import type { ReactNode } from 'react';
import { ClientBillingList } from '../../money/client-billing/list';

export const metadata = { title: 'Quotations · Sales' };
export const dynamic = 'force-dynamic';

export default async function QuotationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const raw = await searchParams;
  return <ClientBillingList params={{ ...raw, docType: 'quote' }} project={null} base="/sales/quotations" />;
}
