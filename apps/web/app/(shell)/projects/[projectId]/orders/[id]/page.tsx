import type { ReactNode } from 'react';
import { OrderView } from '../../../../purchase-orders/[id]/order-view';

export const dynamic = 'force-dynamic';

/** One purchase order, opened from the project's Orders: the order's page inside the project (N-11). */
export default async function ProjectOrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}): Promise<ReactNode> {
  const { projectId, id } = await params;
  return <OrderView id={id} pdf={(await searchParams)['pdf']} projectId={projectId} />;
}
