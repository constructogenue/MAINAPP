-- 0148 — a numbering format carries a version (CF-RG-07).
--
-- Forward-only. Never edit this file.
--
-- The numbering form posts the whole format it drew, so a page opened before
-- somebody's change wrote the old prefix and padding back over it.
-- `format_version` counts the saves of a series' format by a person, and a save
-- names the one its page read. 0 is "never saved": the page shows the default,
-- whether or not a row exists yet. A row made by issuing the first number keeps
-- 0, so an order raised meanwhile refuses nothing; issuing moves `last_number`
-- and never this. The first save by a person writes 1.
--
-- Existing rows start at 0, as every page open now reads them: none was saved
-- through a form that named a version.

ALTER TABLE procurement.number_series
  ADD COLUMN format_version integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT number_series_format_version_check CHECK (format_version >= 0);
