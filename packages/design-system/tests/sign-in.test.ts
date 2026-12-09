import { describe, expect, it } from 'vitest';
import { inviteIn, pathAfterSignIn, signInAddress, type AppAddress } from '../src/sign-in.js';

describe('pathAfterSignIn', () => {
  it.each([
    ['/', '/'],
    ['/bills', '/bills'],
    ['/projects/abc/billing', '/projects/abc/billing'],
    ['/?tenant=7f6b', '/?tenant=7f6b'],
    ['/projects/abc/boq?sort=amount%3Adesc#line-4', '/projects/abc/boq?sort=amount%3Adesc#line-4'],
  ])('keeps a path on this origin: %s', (next, kept) => {
    expect(pathAfterSignIn(next)).toBe(kept);
  });

  it.each([
    ['a backslash after the slash', '/\\evil.example/phish'],
    ['two backslashes', '/\\\\evil.example'],
    ['a second slash', '//evil.example'],
    ['a tab between the slashes', '/\t/evil.example'],
    ['a newline between the slashes', '/\n/evil.example'],
    ['an absolute address', 'https://evil.example/'],
    ['a script address', 'javascript:alert(1)'],
    ['a dot segment before two slashes', '/..//evil.example'],
    ['a dot before two slashes', '/.//evil.example'],
    ['a path that climbs back before two slashes', '/x/..//evil.example'],
    ['escaped dots before two slashes', '/%2e%2e//evil.example'],
    ['a dot and a backslash', '/.\\/evil.example'],
    ['no leading slash', 'bills'],
    ['a space', '/bills now'],
    ['nothing', ''],
  ])('goes home for %s', (_name, next) => {
    expect(pathAfterSignIn(next)).toBe('/');
  });

  it('returns the parsed path, not the string that came in', () => {
    expect(pathAfterSignIn('/a\\b')).toBe('/a/b');
  });

  it('returns only what stays on this origin when the browser reads it again', () => {
    for (const next of ['/', '/bills', '/x/../y', '/./z', '/..//evil.example', '/\\evil.example', '/%2e%2e//evil.example', '/a//b']) {
      const back = pathAfterSignIn(next);
      expect(new URL(back, 'https://here.example').origin, next).toBe('https://here.example');
    }
  });
});

describe('inviteIn', () => {
  it('finds the token and lands without it', () => {
    expect(inviteIn('/?invite=abc123')).toEqual({ token: 'abc123', path: '/' });
    expect(inviteIn('/projects?tab=2&invite=abc123')).toEqual({ token: 'abc123', path: '/projects?tab=2' });
  });

  it('leaves a path with no invitation as it is', () => {
    expect(inviteIn('/bills?page=2')).toEqual({ token: null, path: '/bills?page=2' });
  });
});

class Address implements AppAddress<Address> {
  private readonly url: URL;
  constructor(href: string) {
    this.url = new URL(href);
  }
  get pathname(): string {
    return this.url.pathname;
  }
  set pathname(value: string) {
    this.url.pathname = value;
  }
  get search(): string {
    return this.url.search;
  }
  set search(value: string) {
    this.url.search = value;
  }
  get searchParams(): URLSearchParams {
    return this.url.searchParams;
  }
  clone(): Address {
    return new Address(this.url.href);
  }
  get href(): string {
    return this.url.href;
  }
}

describe('signInAddress', () => {
  it('carries the path and its query in next', () => {
    const here = new Address('https://app.example/projects/abc/billing?tab=2');
    const url = signInAddress(here);
    expect(url.pathname).toBe('/sign-in');
    expect(url.searchParams.get('next')).toBe('/projects/abc/billing?tab=2');
    expect(here.pathname, 'the request address is left alone').toBe('/projects/abc/billing');
  });

  it('carries the query of the home page', () => {
    expect(signInAddress(new Address('https://app.example/?tenant=7f6b')).searchParams.get('next')).toBe('/?tenant=7f6b');
  });

  it('adds nothing for the home page', () => {
    expect(signInAddress(new Address('https://app.example/')).href).toBe('https://app.example/sign-in');
  });
});
