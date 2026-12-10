import type { Loaded } from '@cog/design-system';

// A partial lookup could make a valid PO disappear or misstate its balance.
export async function lookupPages<T>(
  read: (query: Record<string, string>) => Promise<Loaded<{ items: readonly T[]; nextCursor: string | null }>>,
): Promise<Loaded<{ items: T[] }>> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: Loaded<{ items: readonly T[]; nextCursor: string | null }> =
      await read(cursor ? { limit: '200', cursor } : { limit: '200' });
    if (page.kind !== 'ok') return page;
    items.push(...page.data.items);
    cursor = page.data.nextCursor;
    if (cursor === null) break;
    if (!cursor || seen.has(cursor)) return { kind: 'unreachable' };
    seen.add(cursor);
  } while (cursor);
  return { kind: 'ok', data: { items } };
}
