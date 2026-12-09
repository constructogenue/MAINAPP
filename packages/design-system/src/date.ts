/**
 * The product's display date: "14 Sep", with the year only when the day falls
 * outside the current financial year — "14 Sep 2025". India's financial year
 * runs 1 April to 31 March, which is the year every figure on these screens is
 * counted in, so a date inside it needs no year and one outside it always shows
 * one, including a due date that has run into next April.
 *
 * The months are the design's own three letters, not `Intl`'s: en-IN prints
 * September as "Sept" in current ICU, and the design sets "14 Sep".
 *
 * A timestamp is read as the day it was in India, where the work happens; a
 * `YYYY-MM-DD` is already a day and is taken as it is.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

const INDIA_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });

/**
 * The instant a timestamp names. Postgres's `timestamptz::text` ("2026-11-17 10:00:00.123456+00") is not an ISO string: a
 * space where the `T` goes, a bare hour offset, six fractional digits. V8 reads it, WebKit has refused it, and a client
 * component parses these in the browser, so it is made ISO before `new Date` sees it: the first space becomes `T`, a bare
 * `+00` offset becomes `+00:00`, and the fraction is cut to the milliseconds a Date holds.
 */
export function parseTimestamp(text: string): Date {
  const iso = text
    .replace(' ', 'T')
    .replace(/([+-]\d{2})$/, '$1:00')
    .replace(/(\.\d{3})\d+/, '$1');
  return new Date(iso);
}

/**
 * Today, as the day it is in India, `YYYY-MM-DD`: the default of a form's day and the day a due date is judged against
 * (CF-PRJ-27). The UTC day, `toISOString().slice(0, 10)`, is yesterday from 00:00 to 05:30 IST.
 */
export function todayInIndia(now: Date = new Date()): string {
  return INDIA_DAY.format(now);
}

/** The day in India a `YYYY-MM-DD` or an ISO timestamp names, as `YYYY-MM-DD`. */
export function indiaDay(isoDateOrTimestamp: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoDateOrTimestamp)) return isoDateOrTimestamp;
  const at = parseTimestamp(isoDateOrTimestamp);
  if (Number.isNaN(at.getTime())) throw new RangeError(`Not a date: ${isoDateOrTimestamp}`);
  return INDIA_DAY.format(at);
}

/** The first day of the financial year a `YYYY-MM-DD` falls in. */
function financialYearStart(day: string): string {
  const year = Number(day.slice(0, 4));
  return Number(day.slice(5, 7)) >= 4 ? `${String(year)}-04-01` : `${String(year - 1)}-04-01`;
}

/**
 * "14 Sep" for a day in the financial year `today` is in, "14 Sep 2025" for any
 * other. `today` defaults to today in India; pass it where the page already has
 * the server's own day.
 */
export function displayDate(isoDateOrTimestamp: string, today: string = indiaDay(new Date().toISOString())): string {
  const day = indiaDay(isoDateOrTimestamp);
  const month = MONTHS[Number(day.slice(5, 7)) - 1];
  if (month === undefined) throw new RangeError(`Not a date: ${isoDateOrTimestamp}`);
  const short = `${String(Number(day.slice(8, 10)))} ${month}`;
  const start = financialYearStart(indiaDay(today));
  const next = `${String(Number(start.slice(0, 4)) + 1)}-04-01`;
  return day >= start && day < next ? short : `${short} ${day.slice(0, 4)}`;
}
