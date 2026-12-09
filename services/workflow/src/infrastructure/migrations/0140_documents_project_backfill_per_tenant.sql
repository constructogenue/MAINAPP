-- 0140 — the back-fill 0139 meant, run tenant by tenant (O-08, CF-TST-02).
--
-- Forward-only. Never edit this file.
--
-- 0139 back-filled `workflow.documents.project_id` with plain UPDATEs, and it changed no row. It runs as the migrator,
-- which does not bypass row-level security (NOBYPASSRLS, docs/TOOLING-DEFECTS.md 29), and it set no tenant: with
-- `app.tenant_id` unset, `tenancy.current_tenant_id()` is NULL, every forced policy on `workflow.documents` and on the
-- tables it joins admitted nothing, and each UPDATE matched no row without an error. Its isolation tests migrate as the
-- superuser, which ignores the policies, so nothing saw it.
--
-- This runs the same placement once per tenant, inside that tenant's context, so the policies admit that tenant's rows
-- and only those; WITH CHECK holds, as a row keeps its tenant. The tenants come from `tenancy.tenant_ids_for_jobs()`
-- (0117), the narrow door every cross-tenant job already uses: the migrator is granted `app_runtime`, which may call it
-- (`scripts/migrator-bootstrap.mjs`), and `tenancy.tenants` itself is behind the policy pair. A tenant written straight
-- into the table with no directory row, a test fixture, is reached by no job and not by this. The context is local to
-- this migration's transaction, and cleared before it ends.
--
-- What it decides is what the composition root decides at registration (`services/host/src/api/document-project.ts`,
-- with the resolvers of `ENTITY_PROJECT` in `route-projects.ts`): the project of the record a file hangs on, or, for a
-- kind filed on the project itself, the project whose id it names (the project, a drawing, an agreement, a selection, a BOQ
-- schedule, and a site report filed against a project rather than a daily report). The project's own kind is here too:
-- 0105 back-filled it with the same untenanted UPDATE, so on a database migrated without BYPASSRLS it placed nothing, and
-- its pattern read only a lower-case id with hyphens. An id is matched however it was spelt (braces,
-- no hyphens, capitals), as the route's scope reads it. A vendor's or a lead's file, and one on a record with no project,
-- stays NULL, which is honest. Every statement touches only a row still NULL, so a row 0139 or a registration placed is
-- left as it is.

DO $$
DECLARE
  tenant uuid;
BEGIN
  FOR tenant IN SELECT tenancy.tenant_ids_for_jobs() LOOP
    PERFORM set_config('app.tenant_id', tenant::text, true);

    UPDATE workflow.documents d
       SET project_id = o.project_id
      FROM procurement.purchase_orders o
     WHERE d.project_id IS NULL AND d.entity_type = 'purchase_order' AND o.project_id IS NOT NULL
       AND o.tenant_id = d.tenant_id AND replace(o.id::text, '-', '') = lower(regexp_replace(d.entity_id, '[{}-]', '', 'g'));

    UPDATE workflow.documents d
       SET project_id = co.project_id
      FROM projects.change_orders co
     WHERE d.project_id IS NULL AND d.entity_type = 'change_order'
       AND co.tenant_id = d.tenant_id AND replace(co.id::text, '-', '') = lower(regexp_replace(d.entity_id, '[{}-]', '', 'g'));

    UPDATE workflow.documents d
       SET project_id = b.project_id
      FROM projects.boq_items b
     WHERE d.project_id IS NULL AND d.entity_type = 'boq_item'
       AND b.tenant_id = d.tenant_id AND replace(b.id::text, '-', '') = lower(regexp_replace(d.entity_id, '[{}-]', '', 'g'));

    UPDATE workflow.documents d
       SET project_id = i.project_id
      FROM siteops.imprest_requests i
     WHERE d.project_id IS NULL AND d.entity_type = 'site_imprest'
       AND i.tenant_id = d.tenant_id AND replace(i.id::text, '-', '') = lower(regexp_replace(d.entity_id, '[{}-]', '', 'g'));

    UPDATE workflow.documents d
       SET project_id = r.project_id
      FROM siteops.daily_reports r
     WHERE d.project_id IS NULL AND d.entity_type = 'site_report'
       AND r.tenant_id = d.tenant_id AND replace(r.id::text, '-', '') = lower(regexp_replace(d.entity_id, '[{}-]', '', 'g'));

    -- a payment's subject is its bill, whose order is on the project
    UPDATE workflow.documents d
       SET project_id = o.project_id
      FROM procurement.vendor_bills bill
      JOIN procurement.purchase_orders o ON o.tenant_id = bill.tenant_id AND o.id = bill.purchase_order_id
     WHERE d.project_id IS NULL AND d.entity_type = 'payment_request' AND o.project_id IS NOT NULL
       AND bill.tenant_id = d.tenant_id AND replace(bill.id::text, '-', '') = lower(regexp_replace(d.entity_id, '[{}-]', '', 'g'));

    -- the project, and the kinds filed on it, against its id: a site report's only when no daily report took it
    UPDATE workflow.documents d
       SET project_id = p.id
      FROM projects.projects p
     WHERE d.project_id IS NULL AND d.entity_type IN ('project', 'drawing', 'agreement', 'selection', 'boq_schedule', 'site_report')
       AND p.tenant_id = d.tenant_id AND replace(p.id::text, '-', '') = lower(regexp_replace(d.entity_id, '[{}-]', '', 'g'));
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
