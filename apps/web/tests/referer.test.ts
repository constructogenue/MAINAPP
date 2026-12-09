import { describe, expect, it } from 'vitest';
import { refererPage } from '../lib/referer';

const APP = 'http://localhost:3000';
const BACKSLASH = String.fromCharCode(92);

function from(referer: string | null): Request {
  return new Request(`${APP}/export/bills`, referer === null ? {} : { headers: { referer } });
}

describe('refererPage: the page of this app a request came from', () => {
  it('is the page, with its query, when it is of this app’s host', () => {
    const page = refererPage(from(`${APP}/money/bills?view=due`));
    expect(page?.pathname).toBe('/money/bills');
    expect(page?.search).toBe('?view=due');
  });

  it('is none when the request names no page, or a page of another host', () => {
    expect(refererPage(from(null))).toBeNull();
    expect(refererPage(from('https://elsewhere.example/money/bills'))).toBeNull();
    expect(refererPage(from('http://localhost:3001/'))).toBeNull();
    expect(refererPage(from('not an address'))).toBeNull();
  });

  // the standalone server's shape: its own address is the one it is bound to, and the browser's is in `Host`
  const bound = (headers: Record<string, string>): Request => new Request('http://0.0.0.0:3000/export/bills', { headers });

  it('is the page when the Referer is of the host the browser asked for, whatever address the server is bound to', () => {
    const page = refererPage(bound({ host: 'localhost:3000', referer: `${APP}/projects/x/documents?view=all` }));
    expect(page?.pathname).toBe('/projects/x/documents');
    expect(page?.search).toBe('?view=all');
    // and a host is a host however it is written
    expect(refererPage(bound({ host: 'LocalHost:3000', referer: `${APP}/money/bills` }))?.pathname).toBe('/money/bills');
  });

  it('is none for a Referer of another host than the one the browser asked for', () => {
    expect(refererPage(bound({ host: 'localhost:3000', referer: 'http://localhost:3001/money/bills' }))).toBeNull();
    expect(refererPage(bound({ host: 'localhost:3000', referer: 'http://0.0.0.0:3000/money/bills' }))).toBeNull();
    expect(refererPage(bound({ host: 'localhost:3000', referer: 'https://elsewhere.example/money/bills' }))).toBeNull();
  });

  it('behind a proxy, is of the host the proxy was asked for, over either scheme', () => {
    const proxied = (referer: string): Request => bound({ host: 'web:3000', 'x-forwarded-host': 'erp.example.com, web:3000', 'x-forwarded-proto': 'https', referer });
    expect(refererPage(proxied('https://erp.example.com/money/bills'))?.pathname).toBe('/money/bills');
    expect(refererPage(proxied('http://erp.example.com/money/bills'))?.pathname).toBe('/money/bills');
    expect(refererPage(proxied('http://web:3000/money/bills'))).toBeNull();
    expect(refererPage(proxied('https://elsewhere.example/money/bills'))).toBeNull();
  });

  it('compares the host and not the scheme, with port 80 or 443 as none', () => {
    expect(refererPage(bound({ host: 'erp.example.com:80', referer: 'http://erp.example.com/money/bills' }))?.pathname).toBe('/money/bills');
    expect(refererPage(bound({ host: 'erp.example.com', referer: 'https://erp.example.com:443/money/bills' }))?.pathname).toBe('/money/bills');
    // a page the browser holds as https, asked of the app over http behind a proxy that ends TLS, or the other way round
    expect(refererPage(bound({ host: 'erp.example.com:443', referer: 'http://erp.example.com/money/bills' }))?.pathname).toBe('/money/bills');
    expect(refererPage(bound({ host: 'erp.example.com:80', referer: 'https://erp.example.com/money/bills' }))?.pathname).toBe('/money/bills');
    // any other port is another host
    expect(refererPage(bound({ host: 'erp.example.com:8443', referer: 'https://erp.example.com/money/bills' }))).toBeNull();
  });

  it('takes the Host when the proxy names none, and a default port as no port', () => {
    expect(refererPage(bound({ host: 'localhost:3000', 'x-forwarded-host': '', referer: `${APP}/money/bills` }))?.pathname).toBe('/money/bills');
    expect(refererPage(bound({ host: 'erp.example.com:443', referer: 'https://erp.example.com/money/bills' }))?.pathname).toBe('/money/bills');
    expect(refererPage(bound({ host: 'erp.example.com', 'x-forwarded-host': 'erp.example.com:443', referer: 'https://erp.example.com/x' }))?.pathname).toBe('/x');
  });

  it('is none for a page of any scheme but http and https, whose backslash would stay in the path', () => {
    expect(refererPage(bound({ host: 'localhost:3000', referer: `x://localhost:3000/${BACKSLASH}elsewhere.example/x` }))).toBeNull();
    expect(refererPage(bound({ host: 'localhost:3000', referer: 'ftp://localhost:3000/money/bills' }))).toBeNull();
  });

  it('is none for a path that would be protocol-relative in a Location, however the second slash is written', () => {
    expect(refererPage(from(`${APP}//elsewhere.example/x`))).toBeNull();
    expect(refererPage(from(`${APP}/\\elsewhere.example/x`))).toBeNull();
    expect(refererPage(from(`${APP}///elsewhere.example`))).toBeNull();
  });
});
