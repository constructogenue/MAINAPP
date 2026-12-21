'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { INVITATION_LATER, INVITATION_REFUSED, invitationOpensElsewhere, redeemInvitation } from '@cog/design-system/invitation';
import { inviteIn, pathAfterSignIn } from '@cog/design-system/sign-in';
import { API_ROUTES } from '@cog/contracts';
import { SESSION_COOKIE_OPTIONS } from '@cog/contracts/session';
import { api, apiBaseUrl, thisBrowser } from '../../lib/api';
import { THIS_SESSION, currentCredential } from '../../lib/session';

/**
 * Signing in, without the app deciding anything.
 *
 * The credential is sent to `GET /purchase-orders/whoami` and the cookie is set
 * **only if the server resolved a principal from it**. So the app never decides
 * who anyone is; it asks, and stores what came back only when the answer was
 * yes. `identity.resolve_principal` is the only thing that maps a credential to
 * a tenant, and it is a SECURITY DEFINER function the runtime role has no grant
 * on.
 *
 * The failure message is deliberately the same for an unknown credential and a
 * disabled one — a sign-in form that distinguishes them is an account
 * enumeration oracle.
 */

export interface SignInState {
  readonly error: string | null;
}

async function landingPathFor(token: string, fallback: string): Promise<string> {
  if (fallback !== '/') return fallback;
  try {
    const res = await fetch(`${apiBaseUrl()}/api/v1/identity/me/entitlements`, {
      headers: { authorization: `Bearer ${token}`, ...(await thisBrowser()) },
      cache: 'no-store',
    });
    if (!res.ok) return fallback;
    const ent = (await res.json()) as { modules?: string[] };
    const mods = new Set(ent.modules ?? []);
    const hasErp = ['projects', 'crm', 'purchase_orders', 'payments', 'client_billing', 'operations', 'vendors'].some((m) => mods.has(m));
    if (hasErp) return '/';
    return mods.has('hrms') ? '/hrms' : '/my-hrms';
  } catch {
    return fallback;
  }
}

export async function signInWithPassword(_previous: SignInState, form: FormData): Promise<SignInState> {
  const email = String(form.get('email') ?? '').trim().toLowerCase();
  const password = String(form.get('password') ?? '');
  if (!email.includes('@') || password.length === 0) {
    return { error: 'Enter your work email and password.' };
  }
  const asked = inviteIn(pathAfterSignIn(String(form.get('next') ?? '')));

  let res: Response;
  try {
    res = await fetch(`${apiBaseUrl()}/session/v1/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await thisBrowser()) },
      body: JSON.stringify({ email, password }),
      cache: 'no-store',
    });
  } catch {
    return { error: 'The API is not reachable. Nothing was signed in.' };
  }
  const out = (await res.json().catch(() => ({}))) as { token?: string; expiresAt?: string; message?: string };
  if (!res.ok || !out.token || !out.expiresAt) {
    return { error: out.message ?? 'Invalid email or password.' };
  }

  const held = await currentCredential();
  if (held !== null) {
    await api({ credential: held, browser: await thisBrowser() })
      .call(API_ROUTES.endSession, {})
      .catch(() => null);
  }
  const store = await cookies();
  store.set(THIS_SESSION, out.token, { ...SESSION_COOKIE_OPTIONS, expires: new Date(out.expiresAt) });
  redirect(await landingPathFor(out.token, asked.path));
}

export async function acceptInviteWithPassword(_previous: SignInState, form: FormData): Promise<SignInState> {
  const token = String(form.get('token') ?? '').trim();
  const password = String(form.get('password') ?? '');
  const confirmPassword = String(form.get('confirmPassword') ?? '');
  if (token.length < 10) return { error: 'Invitation link is invalid.' };
  if (password.length < 8) return { error: 'Password must be at least 8 characters.' };
  if (password !== confirmPassword) return { error: 'Passwords do not match.' };

  let res: Response;
  try {
    res = await fetch(`${apiBaseUrl()}/invite/v1/accept-password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await thisBrowser()) },
      body: JSON.stringify({ token, password }),
      cache: 'no-store',
    });
  } catch {
    return { error: 'The API is not reachable. Please try again.' };
  }
  const out = (await res.json().catch(() => ({}))) as { token?: string; expiresAt?: string; message?: string };
  if (!res.ok || !out.token || !out.expiresAt) {
    return { error: out.message ?? 'That invitation link is invalid or expired. Ask for a new one.' };
  }

  const store = await cookies();
  store.set(THIS_SESSION, out.token, { ...SESSION_COOKIE_OPTIONS, expires: new Date(out.expiresAt) });
  redirect(await landingPathFor(out.token, '/'));
}

export async function setAccountPassword(form: FormData): Promise<{ ok: boolean; error?: string }> {
  const currentPassword = String(form.get('currentPassword') ?? '');
  const newPassword = String(form.get('newPassword') ?? '');
  const confirmPassword = String(form.get('confirmPassword') ?? '');
  if (newPassword.length < 8) return { ok: false, error: 'Password must be at least 8 characters.' };
  if (newPassword !== confirmPassword) return { ok: false, error: 'Passwords do not match.' };

  const held = await currentCredential();
  if (held === null) return { ok: false, error: 'Not signed in.' };

  let res: Response;
  try {
    res = await fetch(`${apiBaseUrl()}/api/v1/auth/password`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${held}`,
        ...(await thisBrowser()),
      },
      body: JSON.stringify({
        ...(currentPassword.length > 0 ? { currentPassword } : {}),
        newPassword,
      }),
      cache: 'no-store',
    });
  } catch {
    return { ok: false, error: 'The API is not reachable. Try again.' };
  }
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { message?: string };
    return { ok: false, error: err.message ?? 'Could not update password.' };
  }
  return { ok: true };
}

export async function signIn(_previous: SignInState, form: FormData): Promise<SignInState> {
  const credential = String(form.get('credential') ?? '').trim();
  if (credential.length === 0) return { error: 'Enter your credential.' };
  // the address the person was sent to sign in from (`proxy.ts`): a path on
  // this origin and nothing else, or Today, and the invitation it carries, if any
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
    else if (taken.as !== 'staff') invitation = invitationOpensElsewhere(taken.as);
  }

  const result = await api({ credential, browser: await thisBrowser() })
    .call(API_ROUTES.whoami, {})
    .catch(() => null);

  if (result === null) {
    return { error: 'The API is not reachable. Nothing was signed in.' };
  }
  if (!result.ok) {
    return { error: invitation ?? 'That credential does not resolve to an account here.' };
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
          ? 'That credential does not resolve to an account here.'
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
  redirect(await landingPathFor(session.data.token, asked.path));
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
