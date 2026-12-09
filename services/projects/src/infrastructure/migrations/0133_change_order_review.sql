-- A variation is reviewed inside the firm before a client sees it (J-12).
--
-- The chain "Variation internal review" was configured and shown as Active, and
-- nothing read it: a send went straight to the client. `pending_review` is where
-- a sent variation now waits. The client's read leaves it out as it leaves out a
-- draft (`client-view.ts`).
--
-- `review_round` numbers the passes through the chain, one per send, because a
-- variation can come back to draft and go again, and the approvals of an earlier
-- pass decided a different document (RPT-D-4). `review_note` is why the last pass
-- sent it back, for the person who raised it to read on its card.
--
-- `sent_by` and `edited_by` are who sent it and who last changed it. Whoever wrote the figure does not approve it, as whoever raised it
-- does not: anyone in the module can edit and send a draft, and a reviewer who did so would otherwise approve their own figure.
--
-- Withdrawing comes to a route with this change, which the old checks never met. A draft worth nothing is withdrawn like any other,
-- so the zero check allows it; one the client declined keeps the record of that when it is withdrawn, so the decision check allows it.

ALTER TABLE projects.change_orders
  DROP CONSTRAINT change_orders_state_check,
  ADD CONSTRAINT change_orders_state_check CHECK (
    state IN ('draft', 'pending_review', 'pending_client', 'client_approved', 'client_rejected', 'withdrawn')
  ),
  ADD COLUMN review_round   integer NOT NULL DEFAULT 0,
  ADD COLUMN review_sent_at timestamptz,
  ADD COLUMN review_note    text,
  ADD COLUMN sent_by        uuid,
  ADD COLUMN edited_by      uuid,
  ADD CONSTRAINT change_orders_sent_by_fkey
    FOREIGN KEY (tenant_id, sent_by)
    REFERENCES identity.principals (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT change_orders_edited_by_fkey
    FOREIGN KEY (tenant_id, edited_by)
    REFERENCES identity.principals (tenant_id, id) ON DELETE RESTRICT,
  DROP CONSTRAINT change_orders_nonzero_check,
  ADD CONSTRAINT change_orders_nonzero_check CHECK (
    state IN ('draft', 'withdrawn') OR cost_impact <> 0
  ),
  DROP CONSTRAINT change_orders_decision_check,
  ADD CONSTRAINT change_orders_decision_check CHECK (
    state = 'withdrawn'
    OR (state IN ('client_approved', 'client_rejected')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL)
  ),
  ADD CONSTRAINT change_orders_review_sent_check CHECK (
    state <> 'pending_review' OR review_sent_at IS NOT NULL
  );
