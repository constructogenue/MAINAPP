import { cookies } from 'next/headers';
import { SESSION_COOKIE, isSessionToken } from '@cog/contracts/session';

/**
 * The caller's credential, and nothing else.
 *
 * **A different cookie name from every other app**, and that is the point of
 * shipping four deployables rather than one with a role switch: a staff session
 * and a platform session cannot be the same browser session, so a
 * platform cannot arrive at the staff application already authenticated,
 * and a stolen cookie is scoped to one surface.
 *
 * This app never decides who anyone is. It forwards an opaque credential, and
 * `identity.resolve_principal` — a SECURITY DEFINER function the runtime role
 * has no grant on — is the only thing that maps it to a tenant and a principal.
 * The server then refuses it on any surface it does not belong to.
 */

/** The cookie holding this app's session (`packages/contracts/src/session.ts`). */
export const THIS_SESSION = SESSION_COOKIE.admin;

/**
 * What this app forwards for this request: the session it holds, or `null`. A
 * cookie holding anything else, an address typed in by hand say, is no session.
 */
export async function currentCredential(): Promise<string | null> {
  const store = await cookies();
  const value = store.get(THIS_SESSION)?.value;
  return isSessionToken(value) ? value : null;
}
