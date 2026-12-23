import { cookies } from 'next/headers';
import { SESSION_COOKIE, isSessionToken } from '@cog/contracts/session';

/** Session cookie for the standalone HRMS app (`cog-api` issues and verifies it). */
export const THIS_SESSION = SESSION_COOKIE.web;

export async function currentCredential(): Promise<string | null> {
  const store = await cookies();
  const value = store.get(THIS_SESSION)?.value;
  return isSessionToken(value) ? value : null;
}
