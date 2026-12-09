-- 0154 — projects: the units already stored, in their one spelling (D-17).
--
-- Forward-only. Never edit this file.
--
-- A unit was free text, so one unit was stored several ways ("sq.ft", "sqft", "SFT"), and every list that groups or
-- matches by unit split one unit into several. Since D-17 a unit a person types is read through the contract's
-- `canonicalUnit` (packages/contracts/src/units.ts): lower case, dots and every space JavaScript's `\s` names dropped, then
-- looked up in one list of spellings. This respells the rows written before it the same way, with that list as it stood
-- when this was written. A unit not on the list is left exactly as stored, as a typed one is.
--
-- The BOQ, the estimation items and the take-off items: the schedule a measurement and an order are read against. A BOQ
-- line's unit is the same unit respelled, so an approved BOQ says what it said.
--
-- A respelling is not an edit: `version` and `updated_at` are left alone, so a page open over one of these rows still saves,
-- and its next save sends the unit through the same reading. It runs tenant by tenant inside each tenant's context, as 0140,
-- 0150 and 0152 do: the migrator does not bypass row-level security, and with no tenant set the forced policies admit no row.
-- The list is written into each statement, not into a temporary table: TEMPORARY on the database is revoked from PUBLIC
-- (tenancy 0002), and a migrator that does not own the database could not create one.

DO $$
DECLARE
  tenant uuid;
BEGIN
  FOR tenant IN SELECT tenancy.tenant_ids_for_jobs() LOOP
    PERFORM set_config('app.tenant_id', tenant::text, true);
    UPDATE projects.boq_items t SET uom = s.unit
      FROM (VALUES
                    ('sqft', 'sqft'),
                    ('sft', 'sqft'),
                    ('squarefeet', 'sqft'),
                    ('squarefoot', 'sqft'),
                    ('sqm', 'sqm'),
                    ('sqmt', 'sqm'),
                    ('sqmtr', 'sqm'),
                    ('squaremetre', 'sqm'),
                    ('squaremeter', 'sqm'),
                    ('rft', 'rft'),
                    ('runningfeet', 'rft'),
                    ('runningfoot', 'rft'),
                    ('rmt', 'rmt'),
                    ('rm', 'rmt'),
                    ('runningmetre', 'rmt'),
                    ('runningmeter', 'rmt'),
                    ('nos', 'nos'),
                    ('no', 'nos'),
                    ('number', 'nos'),
                    ('numbers', 'nos'),
                    ('cum', 'cum'),
                    ('cubicmetre', 'cum'),
                    ('cubicmeter', 'cum'),
                    ('cft', 'cft'),
                    ('cubicfeet', 'cft'),
                    ('kg', 'kg'),
                    ('kgs', 'kg'),
                    ('kilogram', 'kg'),
                    ('kilograms', 'kg'),
                    ('mt', 'mt'),
                    ('tonne', 'mt'),
                    ('tonnes', 'mt'),
                    ('ltr', 'ltr'),
                    ('litre', 'ltr'),
                    ('litres', 'ltr'),
                    ('liter', 'ltr'),
                    ('m', 'm'),
                    ('metre', 'm'),
                    ('meter', 'm'),
                    ('ft', 'ft'),
                    ('feet', 'ft'),
                    ('foot', 'ft'),
                    ('set', 'set'),
                    ('sets', 'set'),
                    ('pair', 'pair'),
                    ('pairs', 'pair'),
                    ('lot', 'lot'),
                    ('ls', 'ls'),
                    ('lumpsum', 'ls'),
                    ('day', 'day'),
                    ('days', 'day'),
                    ('hr', 'hr'),
                    ('hrs', 'hr'),
                    ('hour', 'hr'),
                    ('hours', 'hr')
           ) AS s (spelling, unit)
     WHERE s.spelling = lower(regexp_replace(t.uom, '[\t\n\v\f\r .\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]', '', 'g')) AND t.uom <> s.unit;
    UPDATE projects.estimation_items t SET uom = s.unit
      FROM (VALUES
                    ('sqft', 'sqft'),
                    ('sft', 'sqft'),
                    ('squarefeet', 'sqft'),
                    ('squarefoot', 'sqft'),
                    ('sqm', 'sqm'),
                    ('sqmt', 'sqm'),
                    ('sqmtr', 'sqm'),
                    ('squaremetre', 'sqm'),
                    ('squaremeter', 'sqm'),
                    ('rft', 'rft'),
                    ('runningfeet', 'rft'),
                    ('runningfoot', 'rft'),
                    ('rmt', 'rmt'),
                    ('rm', 'rmt'),
                    ('runningmetre', 'rmt'),
                    ('runningmeter', 'rmt'),
                    ('nos', 'nos'),
                    ('no', 'nos'),
                    ('number', 'nos'),
                    ('numbers', 'nos'),
                    ('cum', 'cum'),
                    ('cubicmetre', 'cum'),
                    ('cubicmeter', 'cum'),
                    ('cft', 'cft'),
                    ('cubicfeet', 'cft'),
                    ('kg', 'kg'),
                    ('kgs', 'kg'),
                    ('kilogram', 'kg'),
                    ('kilograms', 'kg'),
                    ('mt', 'mt'),
                    ('tonne', 'mt'),
                    ('tonnes', 'mt'),
                    ('ltr', 'ltr'),
                    ('litre', 'ltr'),
                    ('litres', 'ltr'),
                    ('liter', 'ltr'),
                    ('m', 'm'),
                    ('metre', 'm'),
                    ('meter', 'm'),
                    ('ft', 'ft'),
                    ('feet', 'ft'),
                    ('foot', 'ft'),
                    ('set', 'set'),
                    ('sets', 'set'),
                    ('pair', 'pair'),
                    ('pairs', 'pair'),
                    ('lot', 'lot'),
                    ('ls', 'ls'),
                    ('lumpsum', 'ls'),
                    ('day', 'day'),
                    ('days', 'day'),
                    ('hr', 'hr'),
                    ('hrs', 'hr'),
                    ('hour', 'hr'),
                    ('hours', 'hr')
           ) AS s (spelling, unit)
     WHERE s.spelling = lower(regexp_replace(t.uom, '[\t\n\v\f\r .\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]', '', 'g')) AND t.uom <> s.unit;
    UPDATE projects.takeoff_items t SET uom = s.unit
      FROM (VALUES
                    ('sqft', 'sqft'),
                    ('sft', 'sqft'),
                    ('squarefeet', 'sqft'),
                    ('squarefoot', 'sqft'),
                    ('sqm', 'sqm'),
                    ('sqmt', 'sqm'),
                    ('sqmtr', 'sqm'),
                    ('squaremetre', 'sqm'),
                    ('squaremeter', 'sqm'),
                    ('rft', 'rft'),
                    ('runningfeet', 'rft'),
                    ('runningfoot', 'rft'),
                    ('rmt', 'rmt'),
                    ('rm', 'rmt'),
                    ('runningmetre', 'rmt'),
                    ('runningmeter', 'rmt'),
                    ('nos', 'nos'),
                    ('no', 'nos'),
                    ('number', 'nos'),
                    ('numbers', 'nos'),
                    ('cum', 'cum'),
                    ('cubicmetre', 'cum'),
                    ('cubicmeter', 'cum'),
                    ('cft', 'cft'),
                    ('cubicfeet', 'cft'),
                    ('kg', 'kg'),
                    ('kgs', 'kg'),
                    ('kilogram', 'kg'),
                    ('kilograms', 'kg'),
                    ('mt', 'mt'),
                    ('tonne', 'mt'),
                    ('tonnes', 'mt'),
                    ('ltr', 'ltr'),
                    ('litre', 'ltr'),
                    ('litres', 'ltr'),
                    ('liter', 'ltr'),
                    ('m', 'm'),
                    ('metre', 'm'),
                    ('meter', 'm'),
                    ('ft', 'ft'),
                    ('feet', 'ft'),
                    ('foot', 'ft'),
                    ('set', 'set'),
                    ('sets', 'set'),
                    ('pair', 'pair'),
                    ('pairs', 'pair'),
                    ('lot', 'lot'),
                    ('ls', 'ls'),
                    ('lumpsum', 'ls'),
                    ('day', 'day'),
                    ('days', 'day'),
                    ('hr', 'hr'),
                    ('hrs', 'hr'),
                    ('hour', 'hr'),
                    ('hours', 'hr')
           ) AS s (spelling, unit)
     WHERE s.spelling = lower(regexp_replace(t.uom, '[\t\n\v\f\r .\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]', '', 'g')) AND t.uom <> s.unit;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
