import { cache } from 'react';
import { API_ROUTES } from '@cog/contracts';
import { load } from '@cog/design-system';
import { apiAsCaller } from './api';

/**
 * Whether the signed-in person may export a list (`export_data`, RPT-C-27): the Export link of every list is drawn
 * only when they may, and `/export/<list>` refuses everyone else on the server. Read once per request (`cache`),
 * however many lists a page draws. When the grants cannot be read the link is not drawn: a link that may only be
 * refused is the dead control CF-RG-50 is about.
 */
export const mayExportLists = cache(async (): Promise<boolean> => (await callerActions())?.includes('export_data') ?? false);

/**
 * The signed-in person's modules and powers, read once per request (`cache`): the shell layout reads it for the menu
 * and the route gate, and a page that asks through this function gets that one answer rather than a second
 * round-trip after its own reads (which kept the Projects list on its loading skeleton for a request longer). A page
 * that still loads `API_ROUTES.myEntitlements` itself makes its own call; the export check and the pages changed with
 * it (Projects, Variations, Reports) ask through here.
 */
export const myEntitlements = cache(async () => load(await apiAsCaller(), API_ROUTES.myEntitlements, {}));

/**
 * The tenant's optional workflows that are switched on, read once per request (`cache`); `null` when they could not
 * be read, which `drawn` takes as "every one is on" (the sidebar's own rule).
 */
export const optionalModulesOn = cache(async (): Promise<readonly string[] | null> => {
  const modules = await load(await apiAsCaller(), API_ROUTES.modules, {});
  return modules.kind === 'ok' ? modules.data.items.filter((m) => m.enabled).map((m) => m.key) : null;
});

/**
 * The signed-in person's named powers, read once per request; `null` when the API could not be reached, so a caller
 * can say that rather than refuse a power it could not read.
 */
export const callerActions = cache(async (): Promise<readonly string[] | null> => {
  const me = await myEntitlements();
  if (me.kind === 'unreachable') return null;
  return me.kind === 'ok' ? me.data.actions : [];
});
