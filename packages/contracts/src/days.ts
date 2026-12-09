import { z } from 'zod';

/**
 * Today in India, as YYYY-MM-DD: the calendar every date in this product is read in. `service-kit`'s `todayInIndia` is the
 * same day; the contracts cannot depend on the kit, which depends on them.
 */
function todayInIndia(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * The day something already happened: a survey carried out, a measurement taken, money received, time worked, a fault
 * reported, a client's word given. A day still to come cannot record any of them, so it is refused, naming the field (D-13).
 * Compared as ISO strings, which order as the days do.
 */
export const happenedOn = z.iso.date().refine((day) => day <= todayInIndia(), 'cannot be after today');
