import { todayInIndia } from '@cog/design-system';

/**
 * The Monday of the week a day falls in, as `YYYY-MM-DD`: the week the site's weekly roll-up is read for (a week runs
 * Monday to Sunday). The day is India's, not the UTC day, which is yesterday from 00:00 to 05:30 IST (CF-PO-17).
 */
export function mondayOf(day: string = todayInIndia()): string {
  const at = new Date(`${day}T00:00:00Z`);
  // getUTCDay: Sunday 0 … Saturday 6; Monday is 0 days back, Sunday 6
  at.setUTCDate(at.getUTCDate() - ((at.getUTCDay() + 6) % 7));
  return at.toISOString().slice(0, 10);
}
