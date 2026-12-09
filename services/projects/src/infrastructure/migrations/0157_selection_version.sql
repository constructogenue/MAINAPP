-- 0157 — a room selection carries the version a write moves on (CF-PRJ-16).
--
-- Forward-only. Never edit this file.
--
-- A selection the client has not approved is revised whole: its item, model, finish, price, quantity and dates are written
-- as the form holds them, and it is proposed again (`reviseSelection`). Written whole, a revise from a page opened before
-- another write to the same item would put back what that write changed, silently: the shape BOQ-04 named for the BOQ. The
-- revise now names the version its page read and is refused (409) when the item has moved on since; every write to the row
-- (a decision, an alternative applied, a revise) moves it on.
--
-- A column with a constant default: every existing row starts at 1, as a new one does, and no row is rewritten one by one.

ALTER TABLE projects.room_selections ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE projects.room_selections ADD CONSTRAINT room_selections_version_check CHECK (version >= 1);
