-- J-05, RPT-D-17: a goods receipt is recorded against the order line it delivers.
--
-- A receipt had no link to any order: its price was typed on the call, and nothing could say that 500 sheets came in against
-- an order of 40. From here a receipt names its order line. The service refuses one that does not, one against an order not
-- approved, and one that would take the line past what it ordered, and prices it from the line's own rate.
--
-- Composite, tenant first: referential integrity is exempt from RLS, so a single-column key would let one tenant's receipt
-- name another tenant's order line. The line is never deleted once something is received against it: an edit that would
-- replace the lines is refused first, in its own words (`updatePurchaseOrder`), and this key is the rule underneath.
--
-- Only a receipt names a line. That every NEW receipt names one is the service's rule rather than this CHECK's: receipts
-- recorded before this migration named none, and a CHECK covering them, even NOT VALID, would refuse their check-in
-- (an UPDATE of an old row is checked) for a reason that is not theirs.

ALTER TABLE procurement.stock_movements ADD COLUMN purchase_order_line_id uuid;

ALTER TABLE procurement.stock_movements
  ADD CONSTRAINT stock_movements_order_line_fkey
  FOREIGN KEY (tenant_id, purchase_order_line_id) REFERENCES procurement.purchase_order_lines (tenant_id, id);

ALTER TABLE procurement.stock_movements
  ADD CONSTRAINT stock_movements_order_line_receipt_check
  CHECK (purchase_order_line_id IS NULL OR kind = 'receipt');

CREATE INDEX stock_movements_order_line_idx
  ON procurement.stock_movements (tenant_id, purchase_order_line_id)
  WHERE purchase_order_line_id IS NOT NULL;
