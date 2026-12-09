import { NextResponse, type NextRequest } from 'next/server';
import { SESSION_COOKIE, isSessionToken } from '@cog/contracts/session';
import { secured } from '@cog/design-system/security-headers';
import { signInAddress } from '@cog/design-system/sign-in';

/**
 * The security headers — a nonce-based content security policy, HSTS over
 * HTTPS, and the rest (`packages/design-system/src/security-headers.ts`) — on
 * every page this app serves, and sign-in for anyone holding no session, carrying
 * the path they asked for so they come back to it (CF-RG-99). It is not an
 * authorization check: the server does those on every read.
 */
export function proxy(request: NextRequest): NextResponse {
  return secured(request, (headers) => {
    if (request.nextUrl.pathname.startsWith('/sign-in')) return NextResponse.next({ request: { headers } });
    // A form's POST goes on to its action, which answers in the form: a redirect
    // in answer to a server action crashes the page and loses what was typed (N-12).
    if (request.method !== 'GET' && request.method !== 'HEAD') return NextResponse.next({ request: { headers } });
    // A link with an invitation goes to sign-in even with a session here: nothing else redeems it, and the session may
    // be somebody else's.
    if (isSessionToken(request.cookies.get(SESSION_COOKIE.client)?.value) && !request.nextUrl.searchParams.has('invite')) {
      return NextResponse.next({ request: { headers } });
    }
    return NextResponse.redirect(signInAddress(request.nextUrl));
  });
}

export const config = {
  // every page; never a static file or Next's own routes
  matcher: ['/((?!_next|favicon\.ico|.*\.(?:png|svg|woff2|ico)$).*)'],
};
