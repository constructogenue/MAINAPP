-- 0145 — a payment schedule carries a version (CF-RG-81).
--
-- Forward-only. Never edit this file.
--
-- Replacing the schedule deletes the agreement's stages and inserts the new
-- set, and nothing said which set the page had read, so a stale tab's two
-- stages silently replaced the four saved a moment before. `stages_version`
-- counts the replacements of an agreement's schedule, and a replacement names
-- the one its page read. It sits on the agreement, the one row a schedule
-- belongs to; edits to the agreement's own terms leave it.
--
-- Existing rows start at 1, as every page open now reads them.

ALTER TABLE projects.commercial_agreements
  ADD COLUMN stages_version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT commercial_agreements_stages_version_check CHECK (stages_version >= 1);
