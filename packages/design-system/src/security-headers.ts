import { NextResponse, type NextRequest } from 'next/server';

/**
 * The security headers every app answers with, set once in each app's
 * `proxy.ts` through `secured()`.
 *
 * **The content security policy is nonce-based.** A fresh nonce per request is
 * put on the request as a `Content-Security-Policy` header, where Next reads it
 * and stamps it on every script it renders; the same policy goes on the
 * response. `'strict-dynamic'` lets a nonced script load the chunks it asks
 * for, and nothing else runs: an injected `<script>` has no nonce. A nonce is
 * per request, so every page renders dynamically (each app's root layout says
 * so) — a page prerendered at build time would carry no nonce and run nothing.
 *
 * `style-src` is nonce-only, plus this origin's stylesheet. Style *attributes*
 * are allowed (`style-src-attr 'unsafe-inline'`): the charts position their
 * marks with custom properties in `style` (`chart-grammar.tsx`, `chart.tsx`),
 * and an attribute cannot carry a nonce. An attribute cannot run script.
 *
 * **Development differs in exactly two ways**, keyed on `NODE_ENV`, which
 * `next build` and `next start` set to `production` and `next dev` to
 * `development` — the flag that decides a production build, never a host name:
 * React's dev tooling needs `'unsafe-eval'`, and the dev server injects
 * `<style>` elements with no nonce, so dev styles are `'unsafe-inline'`.
 */

export interface PolicyInput {
  readonly nonce: string;
  /** `next dev`, not a production build. */
  readonly dev: boolean;
  /** Object storage's origin (`S3_PUBLIC_ENDPOINT`), where uploads go and files come from. */
  readonly storageOrigin: string | null;
}

export function contentSecurityPolicy({ nonce, dev, storageOrigin }: PolicyInput): string {
  const storage = storageOrigin === null ? [] : [storageOrigin];
  const directives: Array<[string, string[]]> = [
    ['default-src', ["'self'"]],
    ['script-src', ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...(dev ? ["'unsafe-eval'"] : [])]],
    ['style-src', dev ? ["'self'", "'unsafe-inline'"] : ["'self'", `'nonce-${nonce}'`]],
    ['style-src-attr', ["'unsafe-inline'"]],
    ['img-src', ["'self'", ...storage]],
    ['font-src', ["'self'"]],
    ['connect-src', ["'self'", ...storage, ...(dev ? ['ws:'] : [])]],
    ['object-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['frame-ancestors', ["'none'"]],
    ['form-action', ["'self'"]],
  ];
  return directives.map(([name, values]) => `${name} ${values.join(' ')}`).join('; ');
}

/** No screen uses a camera, a microphone, a location or a payment request. */
export const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=()';
export const HSTS = 'max-age=63072000; includeSubDomains';

/**
 * The headers besides the policy. HSTS only over HTTPS: sent over plain HTTP a
 * browser ignores it, and on `localhost` it would pin every local port to TLS.
 */
export function securityHeaders(https: boolean): ReadonlyArray<readonly [string, string]> {
  return [
    ['Referrer-Policy', 'strict-origin-when-cross-origin'],
    ['Permissions-Policy', PERMISSIONS_POLICY],
    ['X-Content-Type-Options', 'nosniff'],
    ...(https ? ([['Strict-Transport-Security', HSTS]] as const) : []),
  ];
}

/** Over HTTPS, as the client asked: behind a proxy that terminates TLS, from its forwarded scheme. */
export function servedOverHttps(request: Request): boolean {
  const forwarded = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  return (forwarded ?? new URL(request.url).protocol.replace(':', '')) === 'https';
}

function freshNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function originOf(url: string | undefined): string | null {
  if (url === undefined || url.trim() === '') return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * Every app's proxy: a nonce and a policy for this request, then whatever the
 * app decides (`decide` gets the request headers to pass on, and answers
 * `NextResponse.next({ request: { headers } })` or a redirect), with the
 * headers set on the answer.
 */
export function secured(request: NextRequest, decide: (headers: Headers) => NextResponse): NextResponse {
  const nonce = freshNonce();
  const policy = contentSecurityPolicy({
    nonce,
    dev: process.env['NODE_ENV'] !== 'production',
    storageOrigin: originOf(process.env['S3_PUBLIC_ENDPOINT']),
  });
  const headers = new Headers(request.headers);
  headers.set('x-nonce', nonce);
  headers.set('Content-Security-Policy', policy);

  const response = decide(headers);
  response.headers.set('Content-Security-Policy', policy);
  for (const [name, value] of securityHeaders(servedOverHttps(request))) response.headers.set(name, value);
  return response;
}
