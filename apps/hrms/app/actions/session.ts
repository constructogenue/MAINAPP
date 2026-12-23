'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { inviteIn, pathAfterSignIn } from '@cog/design-system/sign-in';
import { API_ROUTES } from '@cog/contracts';
import { SESSION_COOKIE_OPTIONS } from '@cog/contracts/session';
import { api, apiBaseUrl, thisBrowser } from '../../lib/api';
import { THIS_SESSION, currentCredential } from '../../lib/session';

export interface SignInState {
  readonly error: string | null;
}

async function landingPathFor(token: string, fallback: string): Promise<string> {
  if (fallback !== '/' && fallback.startsWith('/')) return fallback;
  try {
    const res = await fetch(`${apiBaseUrl()}/api/v1/identity/me/entitlements`, {
      headers: { authorization: `Bearer ${token}`, ...(await thisBrowser()) },
      cache: 'no-store',
    });
    if (!res.ok) return '/me';
    const ent = (await res.json()) as { modules?: string[] };
    return (ent.modules ?? []).includes('hrms') ? '/admin' : '/me';
  } catch {
    return '/me';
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
  redirect('/me');
}

export async function signOut(): Promise<void> {
  const session = await currentCredential();
  if (session !== null) {
    await api({ credential: session, browser: await thisBrowser() })
      .call(API_ROUTES.endSession, {})
      .catch(() => null);
  }
  const store = await cookies();
  store.delete(THIS_SESSION);
  redirect('/sign-in');
}
