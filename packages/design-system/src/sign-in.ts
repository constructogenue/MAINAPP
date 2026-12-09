/**
 * Coming back to the page a person asked for, in all four apps.
 *
 * Two halves. `signInAddress` is where a proxy sends someone with no session,
 * carrying the path they asked for in `next`. `pathAfterSignIn` is what a sign-in
 * action reads back, and `next` is the browser's to write, so it is not trusted.
 */

/** A base no real request has, so a `next` that names any other origin shows up as a different origin. */
const HERE = 'https://this-app.invalid';

/**
 * The path `next` names on this origin, or `/`.
 *
 * **Parsed the way the browser will parse it, never matched by shape.** A pattern
 * saying "one slash, then no second slash" accepts `/\\evil.com`, and a browser
 * reads a backslash as a slash in an http address, so that is `https://evil.com/`
 * (N-14, RPT-C-11). The same goes for a tab or a newline inside `/<tab>/evil.com`,
 * which the parser drops. So the origin is read from the parsed address, and what
 * is returned is the parsed path, never the string that came in.
 *
 * **And the browser parses what this returns a second time,** when it follows the
 * redirect. `/..//evil.com` is on this origin as written, and its parsed path is
 * `//evil.com`, which is another site once read again. So the result has to hold
 * on its own: a path beginning with two slashes goes home.
 */
export function pathAfterSignIn(next: string): string {
  if (!next.startsWith('/') || /\s/.test(next)) return '/';
  let url: URL;
  try {
    url = new URL(next, HERE);
  } catch {
    return '/';
  }
  if (url.origin !== HERE || url.pathname.startsWith('//')) return '/';
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The invitation a path carries, if any, and that path without it, where the person lands once redeemed. */
export function inviteIn(path: string): { readonly token: string | null; readonly path: string } {
  const url = new URL(path, HERE);
  const token = url.searchParams.get('invite');
  url.searchParams.delete('invite');
  return { token, path: `${url.pathname}${url.search}${url.hash}` };
}

/** What a proxy's `request.nextUrl` offers: `NextURL`, without this package depending on Next at run time. */
export interface AppAddress<Self> {
  pathname: string;
  search: string;
  readonly searchParams: URLSearchParams;
  clone(): Self;
}

/** The sign-in page's address for someone who asked for `here`, with the path to come back to. */
export function signInAddress<Self extends AppAddress<Self>>(here: Self): Self {
  const asked = `${here.pathname}${here.search}`;
  const url = here.clone();
  url.pathname = '/sign-in';
  url.search = '';
  if (asked !== '/') url.searchParams.set('next', asked);
  return url;
}

/**
 * The browser this server is speaking for, told to the API.
 *
 * Every call reaches the API from this app's server, so without these every browser
 * signing in through it is one address to the API's sign-in limits, and one person's
 * failures lock out everyone who is trying to sign in (RPT-C-8). The API believes the
 * address only alongside this server's credential (`WEB_SERVER_KEY`, server-only), so
 * a caller that is not this server cannot choose a bucket by writing the header.
 *
 * The address is the last `X-Forwarded-For` hop: a proxy in front of this app appends
 * to that header or overwrites it (Vercel does), and anything before its hop is what
 * the browser wrote. With no proxy, Next.js sets the header to the socket's peer unless
 * the browser sent one, which it keeps. That limit is recorded, not hidden
 * (`docs/ARCHITECTURE.md` §12): a deployment puts a proxy in front.
 */
export function browserHeaders(forwardedFor: string | null, serverKey: string | undefined): Record<string, string> {
  const address = forwardedFor?.split(',').at(-1)?.trim() ?? '';
  if (serverKey === undefined || serverKey === '' || address === '') return {};
  return { 'x-cog-browser-address': address, 'x-cog-server-key': serverKey };
}
