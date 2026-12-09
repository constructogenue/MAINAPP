import type { ReactNode } from 'react';
import { redirect } from 'next/navigation';
import { API_ROUTES } from '@cog/contracts';
import { PortalBar, identifiesNobody, load } from '@cog/design-system';
import { apiAsCaller } from '../../lib/api';
import { signOut } from '../actions/session';
import { currentCredential } from '../../lib/session';

/**
 * The back office — the operator console (`docs/design/11-settings.html`,
 * "Operator console"): the same dark bar as the product, with what the
 * operator has and nothing more — the mark, whose console this is, the
 * person; no search, no bell, no switcher, no gear. It is ours and never
 * pitched.
 *
 * A platform account belongs to no tenant. Everything reachable from here is on
 * `/platform/v1`, which is mounted outside `tenantMiddleware` — so this console
 * cannot read a tenant's data even by accident, because the mechanism that
 * would let it (a tenant id on the connection) is never set.
 */
export default async function SignedInLayout({ children }: { children: ReactNode }): Promise<ReactNode> {
  if ((await currentCredential()) === null) redirect('/sign-in');
  const client = await apiAsCaller();
  const me = await load(client, API_ROUTES.platformWhoami, {});
  // a session that identifies nobody (revoked, signed out, run out) is answered 401 by the console since CF-RG-47: sign in
  // again, as the portals do
  if (identifiesNobody(me)) redirect('/sign-in');
  // The console answers an ended session and a tenant's login in the same words. Only
  // the first signs in again; the page below refuses the second, and says so for any
  // other failure, a fault or a limit.
  if (me.kind === 'refused' && me.error.code === 'FORBIDDEN') {
    const session = await load(client, API_ROUTES.sessionAlive, {});
    if (session.kind === 'ok' && !session.data.alive) redirect('/sign-in');
  }

  return (
    <div className="portal">
      <PortalBar
        app="operator"
        who={me.kind === 'ok' ? me.data.address : 'Operator'}
        firm="Operator console"
        menu={
          <div className="menu-foot">
            <form action={signOut}>
              <button type="submit" className="btn sm">
                Sign out
              </button>
            </form>
          </div>
        }
      />
      <main className="p-body" id="content" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}
