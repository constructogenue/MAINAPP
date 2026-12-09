import { afterEach, describe, expect, it, vi } from 'vitest';
import { mondayOf } from '../lib/week';

/**
 * `mondayOf` names the week the site's weekly roll-up is read for: the Monday, in India, of the week a day falls in (a week
 * runs Monday to Sunday). Called with no day it reads India's today, which is not the UTC day from 00:00 to 05:30 IST (CF-PO-17).
 * 2026-11-23 is a Monday, 2026-11-22 the Sunday before it and 2026-11-29 the Sunday after.
 */

afterEach(() => {
  vi.useRealTimers();
});

const at = (instant: string): void => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(instant));
};

describe('mondayOf, given a day', () => {
  it('names a Monday as itself', () => {
    expect(mondayOf('2026-11-23')).toBe('2026-11-23');
  });

  it('names the Monday of a day in the middle of the week', () => {
    expect(mondayOf('2026-11-25')).toBe('2026-11-23');
  });

  it('names the Monday six days back for a Sunday, which closes its week', () => {
    expect(mondayOf('2026-11-29')).toBe('2026-11-23');
  });

  it('names the Monday before for the Sunday that ends the week before it', () => {
    expect(mondayOf('2026-11-22')).toBe('2026-11-16');
  });
});

describe('mondayOf, given no day: India\'s today, not the UTC day', () => {
  it('reads 00:00 IST on a Monday as that Monday, though it is still Sunday in UTC', () => {
    at('2026-11-22T18:30:00Z');
    expect(mondayOf()).toBe('2026-11-23');
  });

  it('reads 05:29 IST on a Monday as that Monday, the last minute the UTC day is still Sunday', () => {
    at('2026-11-22T23:59:00Z');
    expect(mondayOf()).toBe('2026-11-23');
  });

  it('reads 05:30 IST on a Monday as that Monday', () => {
    at('2026-11-23T00:00:00Z');
    expect(mondayOf()).toBe('2026-11-23');
  });

  it('reads 23:59 IST on a Sunday as the Monday before: the Sunday still closes its week', () => {
    at('2026-11-22T18:29:00Z');
    expect(mondayOf()).toBe('2026-11-16');
  });
});
