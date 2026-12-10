import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE, isSessionToken } from '@cog/contracts/session';
import { secured } from '@cog/design-system/security-headers';
import { signInAddress } from '@cog/design-system/sign-in';

/**
 * Sign-in keeps the address it was sent from.
 *
 * `docs/design/03-navigation.html`: sign-in always lands at All projects on
 * the firm's Today — and a person sent to sign in from a pasted link is sent
 * back to that link afterwards, not to Today. The shell layout cannot see the
 * path it was asked for, so the redirect happens here, before any screen
 * renders, carrying the path in `next`. Only a path on this origin is ever
 * carried: `signIn` refuses anything else.
 *
 * Not an authorization check — the server does those on every read. There is
 * no reason to render sixty screens' worth of refusals to someone who has not
 * signed in, and this is where that is decided once.
 */
export function proxy(request: NextRequest): NextResponse {
  // The security headers, on every answer — the redirect included (`secured`).
  return secured(request, (headers) => {
    const { pathname } = request.nextUrl;
    if (pathname === '/manifest.webmanifest' || pathname.startsWith('/sign-in')) return NextResponse.next({ request: { headers } });
    // A form's POST goes on to its action, which answers in the form: a redirect in answer to a server action crashes the
    // page and loses what was typed (N-12). With no session the action's call reaches the API with no credential, and the
    // form says "Your session has ended. Sign in again." beside what was typed. Every POST here is a server action: no route
    // handler of this app answers any method but GET (`tests/route-methods.test.ts`). The portals' and the console's proxies
    // do the same.
    if (request.method !== 'GET' && request.method !== 'HEAD') return NextResponse.next({ request: { headers } });
    // A link with an invitation goes to sign-in even with a session here: nothing else redeems it, and the session may
    // be somebody else's.
    if (isSessionToken(request.cookies.get(SESSION_COOKIE.web)?.value) && !request.nextUrl.searchParams.has('invite')) {
      return NextResponse.next({ request: { headers } });
    }
    return NextResponse.redirect(signInAddress(request.nextUrl));
  });
}

export const config = {
  // every page; never a static file or Next's own routes
  matcher: ['/((?!_next|favicon\.ico|.*\.(?:png|svg|woff2|ico)$).*)'],
};
