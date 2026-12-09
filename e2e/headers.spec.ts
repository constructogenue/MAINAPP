import { test, expect } from '@playwright/test';
import { COOKIE, CREDENTIAL, sessionFor, ORIGIN, type AppName } from './routes.js';

/**
 * The security headers, as served: one page of each of the four apps and one
 * API route. On the production builds (review mode) this is the policy a
 * customer's browser gets; `screens.spec.ts` then records every
 * `securitypolicyviolation` on every screen, which is what proves the policy
 * does not break the pages it protects.
 */
const API = process.env['E2E_API_URL'] ?? 'http://localhost:4000';
const PAGE: Record<AppName, string> = { web: '/', admin: '/sign-in', 'vendor-portal': '/sign-in', 'client-portal': '/sign-in' };

function directives(policy: string): Map<string, string> {
  return new Map(policy.split(';').map((d) => d.trim()).filter((d) => d !== '').map((d) => [d.split(' ')[0] ?? '', d.slice(d.indexOf(' ') + 1)]));
}

/** The staff app's page needs its session; the other three answer their sign-in to anyone. */
const cookieFor = async (app: AppName): Promise<Record<string, string>> => (app === 'web' ? { cookie: `${COOKIE.web}=${await sessionFor(CREDENTIAL.web)}` } : {});

for (const app of Object.keys(PAGE) as AppName[]) {
  test(`${app} answers with the security headers`, async ({ request }) => {
    const res = await request.get(`${ORIGIN[app]}${PAGE[app]}`, { headers: await cookieFor(app), maxRedirects: 0 });
    expect(res.status(), `${app} ${PAGE[app]}`).toBe(200);
    const h = res.headers();
    const csp = directives(h['content-security-policy'] ?? '');
    expect(csp.get('default-src')).toBe("'self'");
    expect(csp.get('script-src')).toMatch(/^'self' 'nonce-[A-Za-z0-9+/=]{16,}' 'strict-dynamic'$/);
    expect(csp.get('object-src')).toBe("'none'");
    expect(csp.get('base-uri')).toBe("'none'");
    expect(csp.get('frame-ancestors')).toBe("'none'");
    expect(csp.get('form-action')).toBe("'self'");
    // a production build: no eval, no inline styles beyond attributes
    expect(csp.get('script-src')).not.toContain('unsafe-eval');
    expect(csp.get('style-src')).not.toContain('unsafe-inline');
    expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(h['permissions-policy']).toBe('camera=(), microphone=(), geolocation=(), payment=()');
    expect(h['x-content-type-options']).toBe('nosniff');
    // served over plain HTTP here, so no HSTS: a browser would ignore it, and on localhost it pins every port
    expect(h['strict-transport-security']).toBeUndefined();

    // the nonce the policy names is the one on the page's scripts, and it changes per request
    const nonce = /'nonce-([^']+)'/.exec(csp.get('script-src') ?? '')?.[1] ?? '';
    const html = await res.text();
    expect(html).toContain(`nonce="${nonce}"`);
    const again = await request.get(`${ORIGIN[app]}${PAGE[app]}`, { headers: await cookieFor(app), maxRedirects: 0 });
    expect(again.headers()['content-security-policy']).not.toContain(nonce);
  });
}

test('the staff app’s storage origin is allowed for uploads and files, and only there', async ({ request }) => {
  const res = await request.get(`${ORIGIN.web}/`, { headers: { cookie: `${COOKIE.web}=${await sessionFor(CREDENTIAL.web)}` }, maxRedirects: 0 });
  const csp = directives(res.headers()['content-security-policy'] ?? '');
  expect(csp.get('connect-src')).toMatch(/^'self' http:\/\/localhost:\d+$/);
  expect(csp.get('img-src')).toBe(csp.get('connect-src'));
});

test('the sign-in redirect carries the headers too', async ({ request }) => {
  const res = await request.get(`${ORIGIN.web}/projects`, { maxRedirects: 0 });
  expect(res.status()).toBe(307);
  expect(res.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(res.headers()['x-content-type-options']).toBe('nosniff');
});

test('an API route answers with nosniff and no-store, and no CORS header for an app’s origin', async ({ request }) => {
  const res = await request.get(`${API}/api/v1/projects`, {
    headers: { authorization: `Bearer ${CREDENTIAL.web}`, origin: ORIGIN.web },
  });
  expect(res.status()).toBe(200);
  const h = res.headers();
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['cache-control']).toBe('no-store');
  expect(h['access-control-allow-origin']).toBeUndefined();
  expect(h['strict-transport-security']).toBeUndefined();
});
