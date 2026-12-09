import { API_ROUTES, type ApiClient, type PlatformTenantListResponse } from '@cog/contracts';
import { load, type Loaded } from '@cog/design-system';

type Tenant = PlatformTenantListResponse['items'][number];

/**
 * Every organisation on the deployment, not the window the table is on: a picker offers each one (CF-PTL-14). Walks the
 * server's own cursor at its largest page; a read that fails part-way leaves the organisations it already has, and says it
 * failed (`failed`), so the pickers can say their list is short rather than draw nothing.
 */
export async function allTenants(client: ApiClient): Promise<{ readonly tenants: readonly Tenant[]; readonly failed: boolean }> {
  const everyone: Tenant[] = [];
  let failed = false;
  let cursor: string | null = null;
  // a bound, so a cursor that never ends cannot hold the page: 50 x 200 organisations
  for (let pages = 0; pages < 50; pages += 1) {
    const read: Loaded<PlatformTenantListResponse> = await load(client, API_ROUTES.listTenants, { query: { limit: '200', ...(cursor === null ? {} : { cursor }) } });
    if (read.kind !== 'ok') {
      failed = true;
      break;
    }
    everyone.push(...read.data.items);
    cursor = read.data.nextCursor;
    if (cursor === null) break;
  }
  return { tenants: everyone, failed };
}
