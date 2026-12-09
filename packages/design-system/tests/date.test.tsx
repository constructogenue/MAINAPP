import { describe, it, expect, vi } from 'vitest';
import { render } from '@testing-library/react';
import { DayDate, displayDate, indiaDay, parseTimestamp, todayInIndia } from '../src/index.js';

/**
 * The display date: "14 Sep", with the year only when the day is outside the
 * current financial year, which in India runs 1 April to 31 March.
 */
describe('displayDate', () => {
  const TODAY = '2026-09-25'; // financial year 2026-27: 1 Apr 2026 to 31 Mar 2027

  it('prints a day in the current financial year without its year', () => {
    expect(displayDate('2026-09-14', TODAY)).toBe('14 Sep');
    expect(displayDate('2026-09-04', TODAY)).toBe('4 Sep');
  });

  it('holds the financial year to its edges, 1 April and 31 March', () => {
    expect(displayDate('2026-04-01', TODAY)).toBe('1 Apr');
    expect(displayDate('2027-03-31', TODAY)).toBe('31 Mar');
    expect(displayDate('2026-03-31', TODAY)).toBe('31 Mar 2026');
    expect(displayDate('2027-04-01', TODAY)).toBe('1 Apr 2027');
  });

  it('counts January to March as the year that began the April before', () => {
    expect(displayDate('2026-04-10', '2027-02-10')).toBe('10 Apr');
    expect(displayDate('2027-01-05', '2027-02-10')).toBe('5 Jan');
    expect(displayDate('2026-03-10', '2027-02-10')).toBe('10 Mar 2026');
  });

  it('prints every month in the design’s three letters, September as Sep', () => {
    const months = Array.from({ length: 12 }, (_, i) => displayDate(`2026-${String(i + 1).padStart(2, '0')}-15`, '2026-06-01'));
    expect(months.map((m) => m.split(' ')[1])).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
  });

  it('reads a timestamp as the day it was in India', () => {
    // 20:00 UTC on 24 September is 01:30 on the 25th in India
    expect(indiaDay('2026-09-24T20:00:00.000Z')).toBe('2026-09-25');
    expect(displayDate('2026-09-24T20:00:00.000Z', TODAY)).toBe('25 Sep');
  });

  it("says today as India's day, not the UTC day: a form's default day and a due date's judge (CF-PRJ-27)", () => {
    // 20:00 UTC on 28 September is 01:30 on the 29th in India, where the UTC day is still the 28th
    expect(todayInIndia(new Date('2026-09-28T20:00:00Z'))).toBe('2026-09-29');
    expect(todayInIndia(new Date('2026-09-28T18:29:59Z'))).toBe('2026-09-28');
    // and with no instant given, from the clock, as the screens call it
    vi.useFakeTimers({ now: new Date('2026-09-28T20:00:00Z') });
    try {
      expect(todayInIndia()).toBe('2026-09-29');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a Postgres timestamptz::text, which is not an ISO string', () => {
    // the space-separated form with a bare "+00" offset and six fractional digits, as a client component receives it
    const at = parseTimestamp('2026-11-17 10:00:00.123456+00');
    expect(at.toISOString()).toBe('2026-11-17T10:00:00.123Z');
    expect(parseTimestamp('2026-11-17 22:30:00+05:30').toISOString()).toBe('2026-11-17T17:00:00.000Z');
    expect(parseTimestamp('2026-11-17 10:00:00-05').toISOString()).toBe('2026-11-17T15:00:00.000Z');
    expect(indiaDay('2026-11-17 20:00:00.5+00')).toBe('2026-11-18');
    expect(displayDate('2026-11-17 10:00:00.123456+00', '2026-11-18')).toBe('17 Nov');
  });

  it('refuses what is not a date rather than printing something', () => {
    expect(() => displayDate('not a date', TODAY)).toThrow(RangeError);
  });
});

describe('DayDate', () => {
  it('prints the display date and carries the day itself', () => {
    const { container } = render(<DayDate iso="2025-09-14" today="2026-09-25" />);
    const time = container.querySelector('time');
    expect(time?.textContent).toBe('14 Sep 2025');
    expect(time?.getAttribute('datetime')).toBe('2025-09-14');
  });
});
