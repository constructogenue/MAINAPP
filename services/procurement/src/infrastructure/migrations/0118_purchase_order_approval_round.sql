-- Which pass through its approval chain an order is on (RPT-D-4, pass 01 AUTH-05).
--
-- A change to an approved order's vendor or gross sends it back to draft, and it
-- is submitted again. The approvals of the earlier pass decided a different
-- document, but nothing told them apart: `workflow.approval_history` is keyed by
-- the order alone, so the old approvals still counted. On a multi-stage chain a
-- resubmitted order was "already complete"; the person who approved the old
-- version could never approve the new one.
--
-- So each submission starts a new round. `submitForApproval` increments this and
-- clears `approval_stage`, the history row carries the round it was given in
-- (workflow migration 0119), and only the current round's approvals count.
--
-- Existing rows take 1, and so do their history rows (0119):
-- - an order submitted once keeps the approvals it has;
-- - a draft, including one edited back from approved, starts round 2 at its
--   next submission, so its old approvals no longer count. A draft never
--   submitted reads 1 rather than 0; it has no history, so nothing differs.
--
-- NOT repaired: an order that was approved, edited back to draft and
-- RESUBMITTED before this migration. It is waiting with its old approvals and
-- the stale stage the old submit never cleared, all in round 1, and it stays
-- as stuck as it was (refused `chain-complete` on a multi-stage chain). Telling
-- those orders apart needs the submissions, which nothing recorded. Count them
-- before deploying anywhere with data worth keeping:
--   SELECT count(*) FROM procurement.purchase_orders o
--    WHERE o.state = 'pending_approval'
--      AND EXISTS (SELECT 1 FROM workflow.approval_history h
--                   WHERE h.tenant_id = o.tenant_id AND h.entity_type = 'purchase_order'
--                     AND h.entity_id = o.id::text AND h.decision = 'approved'
--                     AND h.occurred_at < o.updated_at);
-- (an overcount: it also finds an order approved at an earlier stage of its one
-- submission). No database this repo has made holds one worth keeping: none has
-- been deployed, and a review stack is reseeded.
--
-- New orders start at 0, and their first submission makes it 1.

ALTER TABLE procurement.purchase_orders
  ADD COLUMN approval_round integer NOT NULL DEFAULT 1;

ALTER TABLE procurement.purchase_orders
  ALTER COLUMN approval_round SET DEFAULT 0;

ALTER TABLE procurement.purchase_orders
  ADD CONSTRAINT purchase_orders_approval_round_check CHECK (approval_round >= 0);

COMMENT ON COLUMN procurement.purchase_orders.approval_round IS
  'The approval round the order is on: incremented by each submission. The '
  'approval history counts only this round''s decisions (RPT-D-4).';
