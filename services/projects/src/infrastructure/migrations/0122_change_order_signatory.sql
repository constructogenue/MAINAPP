-- 0122 — A variation's decision names who recorded it, and the signatory separately.
--
-- Forward-only. Never edit this file.
--
-- `decided_by` held the signatory's name as typed, and nothing recorded who typed it, so any staff login could
-- manufacture a client's commercial approval with nobody to answer for it (RPT-C-28). From here on `decided_by` is
-- the principal who recorded the decision (a staff member holding `record_client_decision`, or the client signing in
-- the client portal), and `signed_by` is the signatory named on it.
--
-- A variation decided before this migration carries the typed name in both: who recorded it was never kept, and is
-- not invented now. The copy is made one tenant at a time through the tenant context, because the table is FORCE RLS
-- and the migrator holds no BYPASSRLS (see identity 0120); a plain UPDATE here would touch no row at all.

ALTER TABLE projects.change_orders ADD COLUMN signed_by text;

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT d.tenant_id FROM tenancy.tenant_directory d ORDER BY d.tenant_id LOOP
    PERFORM set_config('app.tenant_id', v_tenant::text, true);
    UPDATE projects.change_orders
       SET signed_by = decided_by
     WHERE tenant_id = v_tenant AND decided_by IS NOT NULL AND signed_by IS NULL;
  END LOOP;
END
$$;
