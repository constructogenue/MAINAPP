import type { ReactNode } from 'react';
import { OrderView } from './order-view';

export const dynamic = 'force-dynamic';

/** One purchase order, as the firm's Orders open it: `OrderView` draws it. */
export default async function PurchaseOrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const { id } = await params;
  return <OrderView id={id} pdf={(await searchParams)['pdf']} />;
}
