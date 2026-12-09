import { API_ROUTES, type StockLocation } from '@cog/contracts';
import { load, type Loaded } from '@cog/design-system';
import type { apiAsCaller } from './api';

/**
 * Every registered stock location, every page of them (CF-PO-16): the stores a receipt or a transfer is put into are
 * chosen from these, so a picker built from the first page only would leave a store off it once a firm registers more
 * than a page holds. Pages of 200, up to 25 of them; a read that fails is answered as it failed.
 */
export async function loadAllStockLocations(client: Awaited<ReturnType<typeof apiAsCaller>>): Promise<Loaded<{ readonly items: readonly StockLocation[] }>> {
  const first = await load(client, API_ROUTES.listStockLocations, { query: { limit: '200' } });
  if (first.kind !== 'ok') return first;
  const items = [...first.data.items];
  let cursor = first.data.nextCursor;
  for (let page = 1; cursor !== null && page < 25; page += 1) {
    const next = await load(client, API_ROUTES.listStockLocations, { query: { limit: '200', cursor } });
    if (next.kind !== 'ok') return next;
    items.push(...next.data.items);
    cursor = next.data.nextCursor;
  }
  return { kind: 'ok', data: { items } };
}
