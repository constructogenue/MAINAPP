-- 0175 — Per-PO Payment Terms, General Terms, Expected Delivery & Reference
-- Forward-only. Never edit this file.

ALTER TABLE procurement.purchase_orders
  ADD COLUMN IF NOT EXISTS payment_terms text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS general_terms text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS expected_delivery_date date,
  ADD COLUMN IF NOT EXISTS reference_number text NOT NULL DEFAULT '';
