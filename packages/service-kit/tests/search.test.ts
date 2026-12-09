import { describe, expect, it } from 'vitest';
import { phoneDigits, searchPattern } from '../src/search.js';

describe('searchPattern (D-10)', () => {
  it('matches the words anywhere, trimmed', () => {
    expect(searchPattern('  cement ')).toBe('%cement%');
  });

  it('is no search for nothing typed', () => {
    expect(searchPattern(undefined)).toBeNull();
    expect(searchPattern('')).toBeNull();
    expect(searchPattern('   ')).toBeNull();
  });

  it("escapes LIKE's wildcards and its escape character, so each matches itself", () => {
    expect(searchPattern('50%')).toBe('%50\\%%');
    expect(searchPattern('A_1')).toBe('%A\\_1%');
    expect(searchPattern('C:\\bills')).toBe('%C:\\\\bills%');
    expect(searchPattern('%')).toBe('%\\%%');
  });
});

describe('phoneDigits (D-08)', () => {
  it('reads a phone number however it is spaced', () => {
    expect(phoneDigits('98450')).toBe('98450');
    expect(phoneDigits('4112 7788')).toBe('41127788');
    expect(phoneDigits('+91-98450-12345')).toBe('919845012345');
    expect(phoneDigits('(020) 4112.7788')).toBe('02041127788');
  });

  it('is nothing for a name, a number with letters, or too few digits', () => {
    expect(phoneDigits('Navi Mumbai')).toBeNull();
    expect(phoneDigits('PO-0001')).toBeNull();
    expect(phoneDigits('123')).toBeNull();
    expect(phoneDigits('')).toBeNull();
    expect(phoneDigits(undefined)).toBeNull();
  });
});
