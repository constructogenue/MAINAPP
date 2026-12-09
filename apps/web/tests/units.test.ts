import { describe, expect, it } from 'vitest';
import { UNIT_OPTIONS } from '@cog/contracts';
import { unitChoices } from '../lib/units';

describe('unitChoices: the units a measurement against a project’s BOQ is recorded in', () => {
  it('is the list every unit is read against when the lines use nothing else', () => {
    expect(unitChoices([])).toEqual(UNIT_OPTIONS);
    expect(unitChoices(['sqft', 'nos', 'rmt'])).toEqual(UNIT_OPTIONS);
  });

  it('adds a line’s unit the list does not have, once, in the order the lines first use it', () => {
    const units = unitChoices(['bags', 'sqft', 'drums', 'bags']);
    expect(units.slice(0, UNIT_OPTIONS.length)).toEqual(UNIT_OPTIONS);
    expect(units.slice(UNIT_OPTIONS.length)).toEqual([
      ['bags', 'bags'],
      ['drums', 'drums'],
    ]);
  });

  it('reads a line’s unit as every typed unit is, so another spelling of a listed unit adds nothing', () => {
    expect(unitChoices(['Sq.Ft', 'sq m', ' NOS '])).toEqual(UNIT_OPTIONS);
    expect(unitChoices(['  bags  ']).slice(UNIT_OPTIONS.length)).toEqual([['bags', 'bags']]);
  });
});
