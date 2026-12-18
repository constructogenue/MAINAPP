-- 0180 — Item-specific Rate Contracts (allow multiple specs per trade/period) & Takeoff/Estimation -> BOQ traceability
-- Forward-only. Never edit this file.

ALTER TABLE procurement.rate_contract_items DROP CONSTRAINT IF EXISTS rate_contract_items_no_overlap;
ALTER TABLE procurement.rate_contract_items ADD COLUMN IF NOT EXISTS item_code text NOT NULL DEFAULT '';
ALTER TABLE procurement.rate_contract_items ADD COLUMN IF NOT EXISTS specification text NOT NULL DEFAULT '';
ALTER TABLE procurement.rate_contract_items ADD CONSTRAINT rate_contract_items_no_overlap EXCLUDE USING gist (
  tenant_id          WITH =,
  vendor_id          WITH =,
  trade_code         WITH =,
  lower(description) WITH =,
  uom                WITH =,
  daterange(valid_from, valid_to, '[]') WITH &&
);

ALTER TABLE projects.boq_items
  ADD COLUMN IF NOT EXISTS takeoff_item_id    uuid,
  ADD COLUMN IF NOT EXISTS estimation_item_id uuid,
  ADD COLUMN IF NOT EXISTS source_ref         text NOT NULL DEFAULT '';

CREATE UNIQUE INDEX IF NOT EXISTS boq_items_takeoff_dedup_idx
  ON projects.boq_items (tenant_id, project_id, takeoff_item_id)
  WHERE takeoff_item_id IS NOT NULL;
