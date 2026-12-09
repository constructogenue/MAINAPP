-- Indexes that give a list its order (later-list item 11).
--
-- Each list pages by a keyset: ORDER BY <key>, id, then LIMIT. An index on
-- (tenant_id, <key>, id) in the same direction lets a page be read straight off
-- the index, the tenant condition from the RLS policy as its index condition:
-- no sort of every row the tenant has, whatever that grows to. Audited with the
-- planner forbidden to scan or sort (enable_seqscan, enable_sort off), which is
-- how an index that can serve a query is told from one the planner merely
-- prefers at demo volumes; the lists left without one, and why, are in
-- docs/ARCHITECTURE.md section 6.

-- Orders, newest first: the orders list and a vendor's portal list.
CREATE INDEX purchase_orders_list_idx ON procurement.purchase_orders (tenant_id, created_at DESC, id DESC);
-- Bills to acknowledge and bills paid, newest first; bills due, soonest first.
CREATE INDEX vendor_bills_list_idx ON procurement.vendor_bills (tenant_id, submitted_at DESC, id DESC);
CREATE INDEX vendor_bills_due_list_idx ON procurement.vendor_bills (tenant_id, due_on, id)
  WHERE state = 'acknowledged' AND paid_on IS NULL;
-- Retention held, newest first.
CREATE INDEX retention_holdings_list_idx ON procurement.retention_holdings (tenant_id, created_at DESC, id DESC);
-- Receipts waiting at the gate, newest first.
CREATE INDEX stock_movements_awaiting_list_idx ON procurement.stock_movements (tenant_id, created_at DESC, id DESC)
  WHERE kind = 'receipt' AND checked_in_at IS NULL;
