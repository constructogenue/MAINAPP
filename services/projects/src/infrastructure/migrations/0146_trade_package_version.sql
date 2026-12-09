-- 0146 — a trade package carries a version (CF-RG-07).
--
-- Forward-only. Never edit this file.
--
-- The edit form posts every field it drew, so a page opened before somebody
-- retired a trade brought it back into use when it saved a margin: nothing said
-- which version the page had read. `version` counts the saves of a package, and
-- a save names the one its page read.
--
-- Existing rows start at 1, as every page open now reads them.

ALTER TABLE projects.trade_packages
  ADD COLUMN version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT trade_packages_version_check CHECK (version >= 1);
