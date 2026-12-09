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

-- Payments, newest first.
CREATE INDEX vendor_payments_list_idx ON finance.vendor_payments (tenant_id, paid_on DESC, id DESC);
-- Client invoices, newest first.
CREATE INDEX client_invoices_list_idx ON finance.client_invoices (tenant_id, invoice_date DESC, id DESC);
