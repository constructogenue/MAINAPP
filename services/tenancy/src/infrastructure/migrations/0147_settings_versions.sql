-- 0147 — the organisation's settings carry a version (CF-RG-07).
--
-- Forward-only. Never edit this file.
--
-- Each of these forms posts the whole record it drew, and nothing said which
-- version the page had read, so a page opened before somebody's save wrote its
-- old values back over the new ones. `version` counts the saves of each row,
-- and a save names the one its page read — 0 when there was no row yet.
-- Completing the tax review changes no answer, so it leaves the tax version.
--
-- Existing rows start at 1, as every page open now reads them.

ALTER TABLE tenancy.company_profile
  ADD COLUMN version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT company_profile_version_check CHECK (version >= 1);

ALTER TABLE tenancy.operational_defaults
  ADD COLUMN version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT operational_defaults_version_check CHECK (version >= 1);

ALTER TABLE tenancy.tax_setup
  ADD COLUMN version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT tax_setup_version_check CHECK (version >= 1);
