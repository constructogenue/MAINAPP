-- 0144 — a brief's edits carry a version (CF-RG-86).
--
-- Forward-only. Never edit this file.
--
-- `version` numbers the scope the client agreed to: a draft is edited in place
-- and stays version 1 however often it is saved. So it cannot tell a stale page
-- from a fresh one, and a stale tab's save wrote its old values back over a newer
-- one. `edit_version` counts the edits to what a version says, and a save names
-- the one its page read. Issuing and acknowledging change its status, not what it
-- says, so they leave it: a page that read the draft loses nothing by saving after
-- either, and after an acknowledgement its save becomes the next version.
--
-- Existing rows start at 1, as every page open now reads them.

ALTER TABLE projects.client_briefs
  ADD COLUMN edit_version integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT client_briefs_edit_version_check CHECK (edit_version >= 1);
