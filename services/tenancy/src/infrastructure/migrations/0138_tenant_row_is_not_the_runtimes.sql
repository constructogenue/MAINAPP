-- RPT-C-17: the runtime role could delete a tenant, and every tenant table cascaded from that row.
--
-- One statement, in a request that went wrong or was made to, would have taken a customer's records and their audit trail with them.
-- Nothing in the application writes this table as `app_runtime`: provisioning goes through `tenancy.provision_tenant` and a plan
-- through `tenancy.set_tenant_plan`, both SECURITY DEFINER and owned by `app_auth`, whose own grant (0026) is what they write with.
-- So this grant was only ever the hole.
--
-- The foreign keys go from CASCADE to RESTRICT: a tenant row with records refuses its delete, whoever asks. Removing a tenant is a
-- retention decision with statutory exceptions (RPT-E-6's remainder, docs/audit/testing/fix-plan.md), and when it is built it deletes
-- each table's rows on purpose, in an order it can answer for. A key added later that cascades fails the tenancy isolation suite,
-- which reads the catalog in the gate, and T-SEC-251.
--
-- Postgres cannot change a key's ON DELETE in place, so each is dropped and added again in this one transaction, holding its table
-- for the length of the run while every row is checked. No production database exists yet (OPEN-DECISIONS #3); on a large one this
-- would want `NOT VALID` and a `VALIDATE CONSTRAINT` in a later transaction.

REVOKE INSERT, UPDATE, DELETE ON tenancy.tenants FROM app_runtime;

DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN
    SELECT con.conrelid::regclass AS child, con.conname, pg_get_constraintdef(con.oid) AS def
      FROM pg_constraint con
     WHERE con.contype = 'f'
       AND con.confrelid = 'tenancy.tenants'::regclass
       AND con.confdeltype = 'c'
       -- a partition's key is the parent's, and follows it
       AND con.conparentid = 0
  LOOP
    EXECUTE format(
      'ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s',
      fk.child, fk.conname, fk.conname, replace(fk.def, ' ON DELETE CASCADE', ' ON DELETE RESTRICT')
    );
  END LOOP;
END
$$;
