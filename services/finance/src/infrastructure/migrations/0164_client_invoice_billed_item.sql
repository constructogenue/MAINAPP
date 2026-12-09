-- J-15-INV: a tax invoice names what it bills, a milestone of its project or a variation the client signed off.
--
-- An invoice carried no reference to either, so a milestone's billing could not be seen as billed and a variation could not
-- be followed to its invoice. Both are the projects service's records, in another schema whose migrations stay independent
-- of this one, so these are references the composition root checks when the invoice is raised (the milestone is on the
-- invoice's project; the variation is on it and signed off), as `trade_code` is, and not foreign keys. One or the other, or
-- neither: an invoice for an agreed stage bills that stage, and a variation is billed on its own invoice.

ALTER TABLE finance.client_invoices
  ADD COLUMN milestone_id uuid,
  ADD COLUMN change_order_id uuid;

ALTER TABLE finance.client_invoices
  ADD CONSTRAINT client_invoices_bills_one_check CHECK (milestone_id IS NULL OR change_order_id IS NULL);

CREATE INDEX client_invoices_milestone_idx ON finance.client_invoices (tenant_id, milestone_id) WHERE milestone_id IS NOT NULL;
CREATE INDEX client_invoices_change_order_idx ON finance.client_invoices (tenant_id, change_order_id) WHERE change_order_id IS NOT NULL;
