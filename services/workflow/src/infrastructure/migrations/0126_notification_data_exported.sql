-- 0126 — A notification can say the platform operator exported the organisation's data.
--
-- Forward-only. Never edit this file.
--
-- An operator can export any tenant, and nothing showed the tenant (RPT-C-18). The export now writes an audit event in
-- the tenant and tells whoever holds "Change company settings". A notification's kind and the record it names are closed
-- sets (0064); this widens each by the one value that needs. No row changes, and no policy.

ALTER TABLE workflow.notifications
  DROP CONSTRAINT notifications_kind_check,
  ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN ('approval_requested', 'approval_decided', 'comment_mentioned', 'data_exported'));

ALTER TABLE workflow.notifications
  DROP CONSTRAINT notifications_entity_check,
  ADD CONSTRAINT notifications_entity_check
    CHECK (entity_type IN ('project', 'purchase_order', 'change_order', 'boq_item', 'tenant_export'));
