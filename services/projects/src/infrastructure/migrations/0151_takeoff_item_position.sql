-- 0151 — a takeoff sheet keeps its items in the order they were written (CF-PRJ-24).
--
-- Forward-only. Never edit this file.
--
-- A sheet's items are saved as a set: every item is deleted and written again in one transaction (`saveItems`). They were
-- read back `ORDER BY created_at`, and `created_at` is `now()`, the same instant for every row of that transaction, so the
-- order a person typed came back as whatever order the database chose. Each item now carries its place in the set.
--
-- The rows already written keep 0: they are read in `created_at` order behind it, as before, and take their places on the
-- sheet's next save. No back-fill, so no tenant context is needed here.

ALTER TABLE projects.takeoff_items ADD COLUMN position integer NOT NULL DEFAULT 0;
ALTER TABLE projects.takeoff_items ADD CONSTRAINT takeoff_items_position_check CHECK (position >= 0);
