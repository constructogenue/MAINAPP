-- 0139 — the project of every document filed before the composition root stamped it (O-08).
--
-- Forward-only. Never edit this file.
--
-- 0105 added `project_id` and said the composition root would decide it at registration, from the record a file hangs
-- off. Nothing did until `services/host/src/api/document-project.ts`: only a file filed against the project itself got
-- one. So a drawing, an agreement, a selection or a site report filed against a project's id under the vault's own kinds,
-- and a file on a project's order, variation, BOQ line, imprest, daily report or payment, carried NULL, was missing from
-- the project's Documents tab, and was refused to the project's own people (CF-TST-02).
--
-- This back-fills them the way the host now decides them, by the same records (`ENTITY_PROJECT`): the record's project
-- first, then a project whose id the file names. Each other service's table is read once, here, and never joined again;
-- there is still no foreign key, as 0105 has it. A file on a vendor or a lead, or on a record with no project, stays NULL,
-- which is honest. Run by the migrator, as 0105's own back-fill was.

UPDATE workflow.documents d
   SET project_id = o.project_id
  FROM procurement.purchase_orders o
 WHERE d.project_id IS NULL AND d.entity_type = 'purchase_order'
   AND o.tenant_id = d.tenant_id AND o.id::text = lower(d.entity_id) AND o.project_id IS NOT NULL;

UPDATE workflow.documents d
   SET project_id = co.project_id
  FROM projects.change_orders co
 WHERE d.project_id IS NULL AND d.entity_type = 'change_order'
   AND co.tenant_id = d.tenant_id AND co.id::text = lower(d.entity_id);

UPDATE workflow.documents d
   SET project_id = b.project_id
  FROM projects.boq_items b
 WHERE d.project_id IS NULL AND d.entity_type = 'boq_item'
   AND b.tenant_id = d.tenant_id AND b.id::text = lower(d.entity_id);

UPDATE workflow.documents d
   SET project_id = i.project_id
  FROM siteops.imprest_requests i
 WHERE d.project_id IS NULL AND d.entity_type = 'site_imprest'
   AND i.tenant_id = d.tenant_id AND i.id::text = lower(d.entity_id);

UPDATE workflow.documents d
   SET project_id = r.project_id
  FROM siteops.daily_reports r
 WHERE d.project_id IS NULL AND d.entity_type = 'site_report'
   AND r.tenant_id = d.tenant_id AND r.id::text = lower(d.entity_id);

UPDATE workflow.documents d
   SET project_id = o.project_id
  FROM procurement.vendor_bills bill
  JOIN procurement.purchase_orders o ON o.tenant_id = bill.tenant_id AND o.id = bill.purchase_order_id
 WHERE d.project_id IS NULL AND d.entity_type = 'payment_request'
   AND bill.tenant_id = d.tenant_id AND bill.id::text = lower(d.entity_id) AND o.project_id IS NOT NULL;

-- a file of a kind the firm's records file on the project itself, against the project's id (the host's FILED_ON_THE_PROJECT)
UPDATE workflow.documents d
   SET project_id = p.id
  FROM projects.projects p
 WHERE d.project_id IS NULL AND d.entity_type IN ('drawing', 'agreement', 'selection', 'site_report')
   AND p.tenant_id = d.tenant_id AND p.id::text = lower(d.entity_id);
