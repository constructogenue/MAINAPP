-- 0143 — the realtime event stream, removed (RPT-A-5).
--
-- Forward-only. Never edit this file.
--
-- 0007 made `workflow.events` and a trigger that NOTIFYs `cog_events` on every
-- insert, to replace the legacy's two-second SSE poll. The SSE layer was not
-- ported (PORT-LEDGER: `broadcast.js`, `app/api/events`), so nothing ever
-- listened and nothing ever read a row: each approval and each decline wrote one,
-- and a notification, for no one. Those writes leave `approve-in-transaction.ts`
-- in the same change; this removes what they wrote to.
--
-- The rows that go with the table hold nothing of their own. Each was written in
-- the transaction that wrote the decision's `workflow.audit_events` row, naming
-- the same tenant, entity and decision, and that row stays.
--
-- A realtime layer, when one is built, keeps 0007's rule: a NOTIFY payload
-- carries ids only, because NOTIFY is not subject to row-level security.
--
-- No IF EXISTS and no CASCADE: anything else that came to depend on these fails
-- this migration by name rather than going with it.

-- the trigger, both policies, the index and the grant go with the table
DROP TABLE workflow.events;
DROP FUNCTION workflow.publish_event();
