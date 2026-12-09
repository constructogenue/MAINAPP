import { cookies } from 'next/headers';
import { SESSION_COOKIE, isSessionToken } from '@cog/contracts/session';

/**
 * The caller's credential, and nothing else.
 *
 * **This app never decides who anyone is.** It holds an opaque credential in an
 * httpOnly cookie and forwards it; `identity.resolve_principal` — a SECURITY
 * DEFINER function the runtime role has no grant on — is the only thing that
 * maps it to a tenant and a principal. So a forged cookie authenticates as
 * nobody rather than as somebody else, and every tenant-scoped route answers
 * `TENANT_NOT_RESOLVED`.
 *
 * The legacy derives roles in the browser — `isSuperAdmin(user?.email)` at
 * `POsView.js:136` — which means the client decides what the client may do.
 * There is deliberately no equivalent here: this module exposes a credential,
 * never a role, and nothing in `apps/` reads a role off it.
 *
 * What it holds is a session the API issued, never the credential (RPT-B-2), so a
 * stolen copy dies when the session ends. `httpOnly` stops a script reading it,
 * `sameSite: 'strict'` stops another site sending it, and `secure` stops it
 * crossing the network in the clear.
 */

/** The cookie holding this app's session (`packages/contracts/src/session.ts`). */
export const THIS_SESSION = SESSION_COOKIE.web;

/**
 * What this app forwards for this request: the session it holds, or `null`. A
 * cookie holding anything else, an address typed in by hand say, is no session.
 */
export async function currentCredential(): Promise<string | null> {
  const store = await cookies();
  const value = store.get(THIS_SESSION)?.value;
  return isSessionToken(value) ? value : null;
}
