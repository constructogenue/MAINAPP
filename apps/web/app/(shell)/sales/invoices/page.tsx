import type { ReactNode } from 'react';
import { ClientBillingList } from '../../money/client-billing/list';

export const metadata = { title: 'Sales Invoices · Sales' };
export const dynamic = 'force-dynamic';

export default async function SalesInvoicesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const raw = await searchParams;
  return <ClientBillingList params={{ ...raw, docType: 'tax_invoice' }} project={null} base="/sales/invoices" />;
}
