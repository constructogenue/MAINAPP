-- The round an approval decision was given in (RPT-D-4, pass 01 AUTH-05).
--
-- The owning service numbers a request's passes through its chain
-- (`procurement.purchase_orders.approval_round`, migration 0118) and hands the
-- round to the engine. A decision counts only within its own round, so the
-- approvals of a version that was since edited and resubmitted neither complete
-- the new round nor stop their approver from deciding it.
--
-- Existing rows take 1, the round every order already submitted is on (0118).
-- The default is then dropped: every new decision names its round, and a caller
-- that forgets fails NOT NULL rather than landing in round 1.
--
-- Deploy this with the code that writes the round, not ahead of it: from this
-- migration until that code runs, an approve or decline from the older code
-- fails NOT NULL. Every environment this repo has today migrates and starts
-- the API together.
--
-- One approval per person per stage still holds, now within a round. The engine
-- refuses a second one first (`already-approved-this-stage`); the constraint
-- holds it against any path that bypasses the engine, as before.
--
-- The table stays append-only: this is DDL, and the runtime role still has
-- neither UPDATE nor DELETE on it.

ALTER TABLE workflow.approval_history
  ADD COLUMN approval_round integer NOT NULL DEFAULT 1;

ALTER TABLE workflow.approval_history
  ALTER COLUMN approval_round DROP DEFAULT;

ALTER TABLE workflow.approval_history
  ADD CONSTRAINT approval_history_approval_round_check CHECK (approval_round >= 0);

ALTER TABLE workflow.approval_history
  DROP CONSTRAINT approval_history_one_per_stage_key;

ALTER TABLE workflow.approval_history
  ADD CONSTRAINT approval_history_one_per_stage_key
    UNIQUE (tenant_id, entity_type, entity_id, approval_round, stage_name, approver_id);

-- 0008's comment named the old key; it cannot be edited, so it is replaced here.
COMMENT ON TABLE workflow.approval_history IS
  'Append-only, one trail for every entity type. The UNIQUE on '
  '(tenant, entity, round, stage, approver) is what stops one person satisfying '
  'a multi-approver stage twice within a round — enforced in the database as '
  'well as the engine, because the engine can be bypassed by a future code path '
  'and the constraint cannot.';

COMMENT ON COLUMN workflow.approval_history.approval_round IS
  'The approval round the decision was given in, numbered by the owning service '
  '(a purchase order''s approval_round). Only the current round''s decisions '
  'count (RPT-D-4).';
