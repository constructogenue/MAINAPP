import { UNIT_OPTIONS, canonicalUnit } from '@cog/contracts';

/**
 * The units a quantity against a project's BOQ can be recorded in: the list every unit is read against (`UNIT_OPTIONS`,
 * D-17), then each unit the project's BOQ lines are in that the list does not have, in the order the lines first use it. A
 * line in "bags" is measured in bags: a choice of the list alone could not record it in its own unit. A line's unit is read
 * as every typed unit is (`canonicalUnit`), so "Sq.Ft" is the list's sq ft and not a second one.
 */
export function unitChoices(lineUnits: readonly string[]): ReadonlyArray<readonly [key: string, label: string]> {
  const known = new Set(UNIT_OPTIONS.map(([key]) => key));
  const more: Array<readonly [string, string]> = [];
  for (const typed of lineUnits) {
    const unit = canonicalUnit(typed);
    if (unit === '' || known.has(unit)) continue;
    known.add(unit);
    more.push([unit, unit]);
  }
  return [...UNIT_OPTIONS, ...more];
}
