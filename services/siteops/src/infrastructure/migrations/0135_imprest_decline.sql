-- An imprest request can be declined, with the reason (J-12, CF-PO-19).
--
-- `rejected` has been a legal status since 0038 and nothing could write it, so a
-- request nobody would sanction waited for ever. No row can hold it yet, so the
-- check below holds for everything already here.

ALTER TABLE siteops.imprest_requests
  ADD COLUMN declined_by    uuid,
  ADD COLUMN declined_at    timestamptz,
  ADD COLUMN decline_reason text,
  ADD CONSTRAINT imprest_requests_declined_by_fkey
    FOREIGN KEY (tenant_id, declined_by)
    REFERENCES identity.principals (tenant_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT imprest_requests_decline_check CHECK (
    (status = 'rejected') = (declined_by IS NOT NULL AND decline_reason IS NOT NULL)
  );
