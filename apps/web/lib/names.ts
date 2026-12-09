import { API_ROUTES, type ApiClient } from '@cog/contracts';
import { load } from '@cog/design-system';

/**
 * Names for the staff ids a screen already holds: who raised an order, who decided a step, who owns a lead. A by-id
 * lookup (`/shell/names`), not the directory: the list of every address is `manage_users`'s (RPT-C-12), and a screen
 * that only has to say who did something asks for those people and nobody else. A name the lookup cannot give (the
 * read failed, or the person is gone) is absent from the map, and the screen says so in its own words.
 */
export interface Named {
  readonly name: string;
  readonly email: string;
  /** A login that has been disabled, for a screen that still names it (CF-CRM-18). */
  readonly disabled: boolean;
}

/**
 * The names, and whether the read that fetched them failed. A screen that says "no longer listed" for a person the lookup did
 * not name has to know the difference between a person who is gone and a read that was refused or unreachable (`failed`).
 */
export async function lookupNames(client: ApiClient, ids: ReadonlyArray<string | null | undefined>): Promise<{ readonly names: ReadonlyMap<string, Named>; readonly failed: boolean }> {
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, 200);
  if (wanted.length === 0) return { names: new Map(), failed: false };
  const names = await load(client, API_ROUTES.names, { query: { ids: wanted.join(',') } });
  if (names.kind !== 'ok') return { names: new Map(), failed: true };
  return { names: new Map(names.data.items.map((n) => [n.id, { name: n.name, email: n.email, disabled: n.disabled }] as const)), failed: false };
}

export async function namesFor(client: ApiClient, ids: ReadonlyArray<string | null | undefined>): Promise<ReadonlyMap<string, Named>> {
  return (await lookupNames(client, ids)).names;
}
