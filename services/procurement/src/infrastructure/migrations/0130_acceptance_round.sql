-- A vendor's answer is to what the order said when they answered.
--
-- An edit sends an order back to draft (RPT-D-4), and its next submission is a new round. Without
-- this an acceptance outlived what it accepted: after re-approval the vendor read "Accepted" over
-- lines they had never seen, could bill them, and one who had declined could not answer the new ones.
-- So each answer says which round it was to, and only the order's current round counts.
--
-- Rows already here are read as answers to the round the order is on: nothing says otherwise. One
-- tenant at a time, as the migrator holds no BYPASSRLS (BACKLOG 13), and each statement names its tenant.
-- An organisation made before 0026 is out of reach, and NULL reads as the current round, so its
-- answers stand as they did.

ALTER TABLE procurement.purchase_order_acceptances ADD COLUMN approval_round integer;

COMMENT ON COLUMN procurement.purchase_order_acceptances.approval_round IS
  'Which submission of the order this answers. Only the current one counts. NULL: answered before rounds were recorded, read as current.';

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT d.tenant_id FROM tenancy.tenant_directory d ORDER BY d.tenant_id LOOP
    PERFORM set_config('app.tenant_id', v_tenant::text, true);
    UPDATE procurement.purchase_order_acceptances a
       SET approval_round = o.approval_round
      FROM procurement.purchase_orders o
     WHERE a.tenant_id = v_tenant
       AND o.tenant_id = v_tenant
       AND o.id = a.purchase_order_id;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END
$$;
