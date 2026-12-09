-- 0150 — a deliverable never issued has issued no revision (J-13).
--
-- Forward-only. Never edit this file.
--
-- `revision_count` is the revision a deliverable is on: issuing it makes it the first, and each revision asked for moves it
-- on (0072, `reviewDeliverable`). A new deliverable started at 1, so a draft nobody had issued read "v1.0 (1 issued) · 1 of
-- 2". It starts at 0 now and its first issue makes it 1 (`submitDeliverable`); nothing else about the count changes, so a
-- revision asked for is past the agreed limit at the same point as before.
--
-- The back-fill is a draft's, the one status a deliverable holds only before its first issue (a revision asked for leaves
-- it `revision_requested`, never `draft`). It runs tenant by tenant inside each tenant's context, as 0140 does and for the
-- same reason: the migrator does not bypass row-level security, and with no tenant set the forced policies admit no row.

ALTER TABLE projects.design_deliverables ALTER COLUMN revision_count SET DEFAULT 0;
ALTER TABLE projects.design_deliverables DROP CONSTRAINT design_deliverables_count_check;
ALTER TABLE projects.design_deliverables ADD CONSTRAINT design_deliverables_count_check CHECK (revision_count >= 0);

DO $$
DECLARE
  tenant uuid;
BEGIN
  FOR tenant IN SELECT tenancy.tenant_ids_for_jobs() LOOP
    PERFORM set_config('app.tenant_id', tenant::text, true);
    UPDATE projects.design_deliverables SET revision_count = 0 WHERE status = 'draft' AND revision_count = 1;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
