import type { ReactNode } from 'react';
import { ClientBillingList } from '../../money/client-billing/list';

export const metadata = { title: 'Proforma Invoices · Sales' };
export const dynamic = 'force-dynamic';

export default async function ProformaInvoicesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const raw = await searchParams;
  return <ClientBillingList params={{ ...raw, docType: 'proforma' }} project={null} base="/sales/proforma-invoices" />;
}
