import { API_ROUTES } from '@cog/contracts';
import { load } from '@cog/design-system';
import type { apiAsCaller } from './api';

/**
 * The tax invoices that bill each milestone and each variation of a project (J-15-INV), by their numbers: what a milestone
 * or a signed variation shows as "Billed on …". Cancelled invoices bill nothing. Every page of them is read, so an invoice
 * past the first page still counts; a caller who may not read the project's billing (Client billing), or a read that fails
 * part way, is shown nothing, rather than a wrong "not billed".
 */
export async function billedBy(
  client: Awaited<ReturnType<typeof apiAsCaller>>,
  projectId: string,
): Promise<{ readonly milestones: ReadonlyMap<string, readonly string[]>; readonly variations: ReadonlyMap<string, readonly string[]> } | null> {
  const first = await load(client, API_ROUTES.listClientInvoices, { query: { projectId, limit: '200' } });
  if (first.kind !== 'ok') return null;
  const items = [...first.data.items];
  for (let cursor = first.data.nextCursor; cursor !== null; ) {
    const next = await load(client, API_ROUTES.listClientInvoices, { query: { projectId, limit: '200', cursor } });
    if (next.kind !== 'ok') return null;
    items.push(...next.data.items);
    cursor = next.data.nextCursor;
  }
  const milestones = new Map<string, string[]>();
  const variations = new Map<string, string[]>();
  for (const invoice of items) {
    if (invoice.state === 'cancelled') continue;
    if (invoice.milestoneId !== null) milestones.set(invoice.milestoneId, [...(milestones.get(invoice.milestoneId) ?? []), invoice.number]);
    if (invoice.changeOrderId !== null) variations.set(invoice.changeOrderId, [...(variations.get(invoice.changeOrderId) ?? []), invoice.number]);
  }
  return { milestones, variations };
}
