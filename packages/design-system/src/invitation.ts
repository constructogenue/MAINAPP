import { API_ROUTES, acceptInviteInput } from '@cog/contracts';
import type { ApiClient } from '@cog/contracts';
import { load } from './data.js';

/**
 * Taking up an invitation at sign-in. An entry of its own, for server actions: `index.ts` is imported by every screen, and
 * the contract's schemas pull in the whole of zod, which a browser has no reason to download
 * (`packages/contracts/src/constants.ts`). `tests/browser-weight.test.ts` holds that.
 */

/** What a sign-in says when the invitation it was sent with cannot be taken up, and the person cannot sign in either. */
export const INVITATION_REFUSED =
  'That invitation is for another address, or can no longer be used. Sign in with the address it was sent to, or ask for a new one.';

/** The link is good, and the server could not take it up just now: asking for a new one would meet the same answer. */
export const INVITATION_LATER = 'That invitation could not be taken up just now, and it still works. Try again in a while.';

/** What a sign-in says when an invitation was taken up by a login that opens somewhere else. */
export function invitationOpensElsewhere(kind: string): string {
  const where = kind === 'staff' ? 'the staff app' : `the ${kind} portal`;
  return `Your invitation is taken up. This login opens in ${where}, not here.`;
}

export type Redeemed =
  | { readonly kind: 'taken'; readonly as: string }
  | { readonly kind: 'refused' }
  | { readonly kind: 'later' }
  | { readonly kind: 'unreachable' };

/**
 * Take up an invitation, as whoever `client` speaks for. A link can be anything, so one that could not be a token is
 * refused here rather than thrown out of the request's own check as if the API were unreachable.
 */
export async function redeemInvitation(client: ApiClient, token: string): Promise<Redeemed> {
  if (!acceptInviteInput.safeParse({ token }).success) return { kind: 'refused' };
  const result = await load(client, API_ROUTES.acceptInvite, { body: { token } });
  if (result.kind === 'unreachable') return { kind: 'unreachable' };
  if (result.kind === 'ok') return { kind: 'taken', as: result.data.kind };
  return result.error.code === 'VALIDATION_FAILED' ? { kind: 'refused' } : { kind: 'later' };
}
