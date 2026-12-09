'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { INVITATION_LATER, INVITATION_REFUSED, invitationOpensElsewhere, redeemInvitation } from '@cog/design-system/invitation';
import { inviteIn, pathAfterSignIn } from '@cog/design-system/sign-in';
import { API_ROUTES } from '@cog/contracts';
import { SESSION_COOKIE_OPTIONS } from '@cog/contracts/session';
import { api, thisBrowser } from '../../lib/api';
import { THIS_SESSION, currentCredential } from '../../lib/session';

export interface SignInState {
  readonly error: string | null;
}

/**
 * Sign in, without this app deciding anything.
 *
 * The credential is offered to **clientPortalProjects** — the surface this app
 * actually uses — so a credential that resolves but is not entitled here is
 * rejected at sign-in rather than accepted and then refused on every screen.
 *
 * The failure message is the same for an unknown credential and one of the
 * wrong kind: a sign-in form that distinguishes them is an enumeration oracle.
 */
export async function signIn(_previous: SignInState, form: FormData): Promise<SignInState> {
  const credential = String(form.get('credential') ?? '').trim();
  if (credential.length === 0) return { error: 'Enter your credential.' };
  // the address the person was sent to sign in from (`proxy.ts`): a path on
  // this origin and nothing else, or this app's home, and the invitation it carries, if any
  const asked = inviteIn(pathAfterSignIn(String(form.get('next') ?? '')));

  // An invitation link arrives here as `next`, and this is where it is redeemed: the token
  // says which invitation, and the credential says who is taking it up. A refusal does not
  // stop a sign-in: whoever already took it up clicks the same link again, and somebody with
  // a login elsewhere is that login. It is said only if they cannot sign in at all.
  let invitation: string | null = null;
  if (asked.token !== null) {
    const taken = await redeemInvitation(api({ credential, browser: await thisBrowser() }), asked.token);
    if (taken.kind === 'unreachable') return { error: 'The API is not reachable. Nothing was signed in.' };
    if (taken.kind === 'refused') invitation = INVITATION_REFUSED;
    else if (taken.kind === 'later') invitation = INVITATION_LATER;
    else if (taken.as !== 'client') invitation = invitationOpensElsewhere(taken.as);
  }

  const result = await api({ credential, browser: await thisBrowser() })
    .call(API_ROUTES.clientPortalProjects, {})
    .catch(() => null);

  if (result === null) {
    return { error: 'The API is not reachable. Nothing was signed in.' };
  }
  if (!result.ok) {
    return { error: invitation ?? 'That credential does not open this portal.' };
  }

  // The credential goes no further than this: the browser keeps a session the
  // server can end, which runs out when its cookie does.
  const session = await api({ credential, browser: await thisBrowser() })
    .call(API_ROUTES.createSession, {})
    .catch(() => null);
  if (session === null) return { error: 'The API is not reachable. Nothing was signed in.' };
  if (!session.ok) {
    return {
      error:
        session.error.code === 'AUTH_INVALID' || session.error.code === 'RATE_LIMITED'
          ? 'That credential does not open this portal.'
          : 'Something went wrong on our side. Nothing was signed in.',
    };
  }

  // Signing in again ends the session this cookie held, or it would stay live with
  // nothing able to end it until it ran out.
  const held = await currentCredential();
  if (held !== null) {
    await api({ credential: held, browser: await thisBrowser() })
      .call(API_ROUTES.endSession, {})
      .catch(() => null);
  }

  const store = await cookies();
  store.set(THIS_SESSION, session.data.token, { ...SESSION_COOKIE_OPTIONS, expires: new Date(session.data.expiresAt) });
  redirect(asked.path);
}

export async function signOut(): Promise<void> {
  // Ended on the server first, so a copy of the cookie stops working too. An API
  // it cannot reach does not keep anyone signed in here: the cookie still goes,
  // and the session runs out on its own.
  const session = await currentCredential();
  if (session !== null) {
    await api({ credential: session, browser: await thisBrowser() })
      .call(API_ROUTES.endSession, {})
      .catch(() => null);
  }
  // Set rather than deleted: a browser refuses to overwrite a `__Host-` cookie with one lacking its attributes.
  const store = await cookies();
  store.set(THIS_SESSION, '', { ...SESSION_COOKIE_OPTIONS, maxAge: 0 });
  redirect('/sign-in');
}
