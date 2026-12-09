import { z } from 'zod';

/**
 * Units of measure, one spelling each (D-17).
 *
 * The unit was free text, so one unit came to be written several ways: "12.5 sqft" and "125 sq.ft" in one schedule, a rate
 * agreed "per sq.ft" against a BOQ line "per sqft". Every unit a person types is now read through `canonicalUnit`: a
 * spelling of a unit on this list becomes the list's spelling, and anything else is kept as typed (trimmed), since a trade
 * has units no list foresees. `UNIT_OPTIONS` is the same list for a form that offers a choice.
 */
export const UNIT_OPTIONS: ReadonlyArray<readonly [key: string, label: string]> = [
  ['sqft', 'sq ft'],
  ['sqm', 'sq m'],
  ['rft', 'running ft'],
  ['rmt', 'running m'],
  ['nos', 'nos'],
  ['cum', 'cu m'],
  ['cft', 'cu ft'],
  ['kg', 'kg'],
  ['mt', 'tonne'],
  ['ltr', 'litre'],
  ['m', 'm'],
  ['ft', 'ft'],
  ['set', 'set'],
  ['pair', 'pair'],
  ['lot', 'lot'],
  ['ls', 'lump sum'],
  ['day', 'day'],
  ['hr', 'hour'],
];

/** Other ways each unit is written, keyed as `key` below reads them: lower case, with no dots or spaces. */
const ALIASES: Readonly<Record<string, string>> = {
  sqft: 'sqft',
  sft: 'sqft',
  squarefeet: 'sqft',
  squarefoot: 'sqft',
  sqm: 'sqm',
  sqmt: 'sqm',
  sqmtr: 'sqm',
  squaremetre: 'sqm',
  squaremeter: 'sqm',
  rft: 'rft',
  runningfeet: 'rft',
  runningfoot: 'rft',
  rmt: 'rmt',
  rm: 'rmt',
  runningmetre: 'rmt',
  runningmeter: 'rmt',
  nos: 'nos',
  no: 'nos',
  number: 'nos',
  numbers: 'nos',
  cum: 'cum',
  cubicmetre: 'cum',
  cubicmeter: 'cum',
  cft: 'cft',
  cubicfeet: 'cft',
  kg: 'kg',
  kgs: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  mt: 'mt',
  tonne: 'mt',
  tonnes: 'mt',
  ltr: 'ltr',
  litre: 'ltr',
  litres: 'ltr',
  liter: 'ltr',
  m: 'm',
  metre: 'm',
  meter: 'm',
  ft: 'ft',
  feet: 'ft',
  foot: 'ft',
  set: 'set',
  sets: 'set',
  pair: 'pair',
  pairs: 'pair',
  lot: 'lot',
  ls: 'ls',
  lumpsum: 'ls',
  day: 'day',
  days: 'day',
  hr: 'hr',
  hrs: 'hr',
  hour: 'hr',
  hours: 'hr',
};

/** A unit as typed, in its one spelling when it is a unit on the list; otherwise as typed, trimmed. */
export function canonicalUnit(typed: string): string {
  const key = typed.toLowerCase().replace(/[\s.]/g, '');
  // its own keys only: `constructor` or `__proto__` would otherwise answer with what every object inherits
  return Object.hasOwn(ALIASES, key) ? (ALIASES[key] ?? typed.trim()) : typed.trim();
}

/** A unit a person types: required, at most `max` characters as typed, stored in its one spelling. */
export function unitInput(max = 24) {
  return z.string().trim().min(1).max(max).transform(canonicalUnit);
}
