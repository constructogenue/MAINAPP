/**
 * What a browser holds instead of a credential (RPT-B-2).
 *
 * The cookie used to be the credential itself, so a stolen cookie was a permanent
 * credential and signing out deleted one copy of it. Now it holds a session: an
 * opaque token the API issued against a verified credential, kept there only as a
 * hash, ended by signing out, signing in again or the person being disabled, and
 * good for a working day at most. A cookie holding anything else identifies nobody, so the apps read it as no
 * cookie at all.
 *
 * Apart from the rest of this package, so a proxy can read it without bundling
 * every route's schema.
 */

/**
 * One per app, as it always was, so an app reads only its own. A token itself is
 * good at every door, each of which decides what its holder may do there.
 */
export const SESSION_COOKIE = {
  web: '__Host-cog_session',
  admin: '__Host-cog_admin_session',
  vendor: '__Host-cog_vendor_session',
  client: '__Host-cog_client_session',
} as const;

/**
 * `__Host-` asks the browser to refuse this cookie unless it is Secure, on the
 * path `/` and for no domain, so a sibling host cannot set or shadow it. Secure in
 * every mode: Chromium counts http://localhost as secure, so dev and review mode sign
 * in the same way, and an address other than localhost over http cannot sign in.
 *
 * `strict` is not sent on a request another site started. So a link in an email lands
 * on sign-in, and when a real identity provider arrives (RPT-A-1) its callback, a
 * redirect chain another site started, will have to be tested against this.
 */
export const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  path: '/',
} as const;

const SESSION_TOKEN = /^ses_[A-Za-z0-9_-]{43}$/;

/** Whether a value has the shape of a session the API issued: `ses_` and 32 random bytes, base64url. */
export function isSessionToken(value: string | null | undefined): value is string {
  return typeof value === 'string' && SESSION_TOKEN.test(value);
}
