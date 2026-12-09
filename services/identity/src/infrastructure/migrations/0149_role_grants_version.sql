-- 0149 — a role's grants carry a version (CF-RG-07).
--
-- Forward-only. Never edit this file.
--
-- Saving a role replaces its whole set of grants with the boxes the page drew,
-- and nothing said which set the page had read, so a page opened before
-- somebody's change put the old grants back. `grants_version` sits on the role,
-- the one row its grants belong to, counts the saves of its grants, and a save
-- names the one its page read.
--
-- Existing rows start at 1, as every page open now reads them.

ALTER TABLE identity.role_catalog
  ADD COLUMN grants_version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT role_catalog_grants_version_check CHECK (grants_version >= 1);
