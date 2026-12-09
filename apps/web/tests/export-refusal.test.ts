import { describe, expect, it } from 'vitest';
import { exportGate, exportWhyCookie } from '../lib/export-refusal';
import { EXPORT_WHY_ATTRIBUTES, EXPORT_WHY_COOKIE } from '../app/_components/export-words';

type Read = Parameters<typeof exportGate>[0];
type Code = Extract<Read, { kind: 'refused' }>['error']['code'];

/** The entitlements read refused with this code, as `load` hands it over. */
function refusedWith(code: Code, message: string): Read {
  return { kind: 'refused', error: { code, message, requestId: 'r1' } };
}

const holding = (...actions: string[]) => ({ kind: 'ok', data: { actions } }) as const;

describe('exportGate: what the caller’s grants make of an export (RPT-C-27)', () => {
  it('goes on for a caller holding Export data, and the report’s own power where it needs one', () => {
    expect(exportGate(holding('export_data'), undefined)).toEqual({ kind: 'go' });
    expect(exportGate(holding('export_data', 'view_analytics'), 'view_analytics')).toEqual({ kind: 'go' });
  });

  it('refuses a caller without Export data, or without the report’s power, by the power missing', () => {
    expect(exportGate(holding('view_analytics'), undefined)).toMatchObject({ kind: 'refuse', code: 'no-export', status: 403 });
    expect(exportGate(holding('export_data'), 'view_analytics')).toMatchObject({ kind: 'refuse', code: 'no-analytics', status: 403 });
  });

  it('sends a caller whose session is gone to sign in', () => {
    expect(exportGate(refusedWith('AUTH_EXPIRED', 'Session expired.'), undefined)).toEqual({ kind: 'sign-in' });
    expect(exportGate(refusedWith('AUTH_REQUIRED', 'Sign in.'), undefined)).toEqual({ kind: 'sign-in' });
    expect(exportGate(refusedWith('TENANT_NOT_RESOLVED', 'No tenant.'), undefined)).toEqual({ kind: 'sign-in' });
  });

  it('says a read refused for anything else by its own code and words, not as a missing Export data', () => {
    expect(exportGate(refusedWith('RATE_LIMITED', 'Too many requests.'), undefined)).toEqual({
      kind: 'refuse',
      code: 'RATE_LIMITED',
      status: 429,
      message: 'Too many requests.',
      why: 'Too many requests.',
    });
    expect(exportGate(refusedWith('INTERNAL', 'Something failed.'), undefined)).toMatchObject({ kind: 'refuse', code: 'INTERNAL', status: 502, why: 'Something failed.' });
    expect(exportGate(refusedWith('DEPENDENCY_UNAVAILABLE', 'Identity did not answer.'), 'view_analytics')).toMatchObject({
      kind: 'refuse',
      code: 'DEPENDENCY_UNAVAILABLE',
      status: 502,
    });
  });

  it('says an API that did not answer is unreachable', () => {
    expect(exportGate({ kind: 'unreachable' }, undefined)).toMatchObject({ kind: 'refuse', code: 'unreachable', status: 503 });
  });
});

describe('exportWhyCookie: the server’s sentence, carried back to the page (CF-MNY-12)', () => {
  const valueOf = (cookie: string): string => {
    const value = /^[^=]+=([^;]*);/.exec(cookie)?.[1];
    if (value === undefined) throw new Error(`no value in ${cookie}`);
    return decodeURIComponent(value);
  };

  it('cuts a sentence at 300 characters by code points, never between the halves of an emoji', () => {
    // 299 letters and then an emoji, a pair of UTF-16 halves: cut at 300 code units, the pair is split
    const why = `${'a'.repeat(299)}😀 and more after it`;
    expect(() => encodeURIComponent(why.slice(0, 300))).toThrow(URIError);
    const cookie = exportWhyCookie(why);
    expect(cookie.startsWith(`${EXPORT_WHY_COOKIE}=`)).toBe(true);
    expect(cookie.endsWith(`; ${EXPORT_WHY_ATTRIBUTES}; Max-Age=60`)).toBe(true);
    expect(valueOf(cookie)).toBe(`${'a'.repeat(299)}😀`);
  });

  it('keeps a sentence of 300 characters or fewer whole', () => {
    expect(valueOf(exportWhyCookie('A 26Q needs the deductor’s TAN.'))).toBe('A 26Q needs the deductor’s TAN.');
  });

  it('writes half a pair that arrived alone as U+FFFD instead of throwing', () => {
    expect(valueOf(exportWhyCookie('broken \uD83D here'))).toBe('broken � here');
  });

  it('clears the cookie when there is no sentence, with the attributes that let the browser clear it', () => {
    expect(exportWhyCookie(undefined)).toBe(`${EXPORT_WHY_COOKIE}=; ${EXPORT_WHY_ATTRIBUTES}; Max-Age=0`);
  });
});
