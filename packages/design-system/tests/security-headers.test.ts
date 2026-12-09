import { describe, expect, it } from 'vitest';
import { contentSecurityPolicy, securityHeaders, servedOverHttps } from '../src/security-headers.js';

const directives = (policy: string): Map<string, string> =>
  new Map(policy.split('; ').map((d) => [d.slice(0, d.indexOf(' ')), d.slice(d.indexOf(' ') + 1)]));

describe('the content security policy', () => {
  it('on a production build: nonce-only scripts and styles, nothing framed, nothing posted away', () => {
    const p = directives(contentSecurityPolicy({ nonce: 'abc', dev: false, storageOrigin: 'https://files.example' }));
    expect(p.get('default-src')).toBe("'self'");
    expect(p.get('script-src')).toBe("'self' 'nonce-abc' 'strict-dynamic'");
    expect(p.get('style-src')).toBe("'self' 'nonce-abc'");
    // the charts position marks with custom properties in `style`; an attribute cannot carry a nonce
    expect(p.get('style-src-attr')).toBe("'unsafe-inline'");
    expect(p.get('object-src')).toBe("'none'");
    expect(p.get('base-uri')).toBe("'none'");
    expect(p.get('frame-ancestors')).toBe("'none'");
    expect(p.get('form-action')).toBe("'self'");
    expect(p.get('connect-src')).toBe("'self' https://files.example");
    expect(p.get('img-src')).toBe("'self' https://files.example");
  });

  it('allows eval and inline dev styles only in development', () => {
    const prod = contentSecurityPolicy({ nonce: 'n', dev: false, storageOrigin: null });
    expect(prod).not.toContain('unsafe-eval');
    expect(directives(prod).get('style-src')).not.toContain('unsafe-inline');
    const dev = directives(contentSecurityPolicy({ nonce: 'n', dev: true, storageOrigin: null }));
    expect(dev.get('script-src')).toContain("'unsafe-eval'");
    expect(dev.get('style-src')).toBe("'self' 'unsafe-inline'");
  });

  it('leaves the storage origin out when none is configured', () => {
    const p = directives(contentSecurityPolicy({ nonce: 'n', dev: false, storageOrigin: null }));
    expect(p.get('connect-src')).toBe("'self'");
    expect(p.get('img-src')).toBe("'self'");
  });
});

describe('the other headers', () => {
  it('sends HSTS only over HTTPS', () => {
    const plain = new Map(securityHeaders(false));
    expect(plain.get('Strict-Transport-Security')).toBeUndefined();
    expect(plain.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(plain.get('Permissions-Policy')).toBe('camera=(), microphone=(), geolocation=(), payment=()');
    expect(plain.get('X-Content-Type-Options')).toBe('nosniff');
    expect(new Map(securityHeaders(true)).get('Strict-Transport-Security')).toBe('max-age=63072000; includeSubDomains');
  });

  it('reads the scheme a TLS-terminating proxy forwards before the URL’s own', () => {
    expect(servedOverHttps(new Request('http://app.test/', { headers: { 'x-forwarded-proto': 'https' } }))).toBe(true);
    expect(servedOverHttps(new Request('https://app.test/'))).toBe(true);
    expect(servedOverHttps(new Request('http://app.test/'))).toBe(false);
  });
});
