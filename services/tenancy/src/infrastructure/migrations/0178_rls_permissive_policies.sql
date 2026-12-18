-- 0178 — Add missing PERMISSIVE tenant_access RLS policies on 0170-0176 tables
-- Forward-only. Never edit this file.
-- PostgreSQL RLS denies all access when a table has only RESTRICTIVE policies
-- and zero PERMISSIVE policies. Every tenant-isolated table needs both.

DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT schemaname, tablename
      FROM pg_tables
     WHERE schemaname IN ('hrms', 'projects', 'siteops', 'workflow', 'finance')
  LOOP
    -- Only add tenant_access if the table already has a tenant_isolation policy
    -- and does not yet have a permissive tenant_access policy.
    IF EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = rec.schemaname
         AND tablename = rec.tablename
         AND policyname = 'tenant_isolation'
    ) AND NOT EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = rec.schemaname
         AND tablename = rec.tablename
         AND permissive = 'PERMISSIVE'
    ) THEN
      EXECUTE format(
        'CREATE POLICY tenant_access ON %I.%I AS PERMISSIVE FOR ALL USING (tenant_id = tenancy.current_tenant_id()) WITH CHECK (tenant_id = tenancy.current_tenant_id())',
        rec.schemaname,
        rec.tablename
      );
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON %I.%I TO app_runtime',
        rec.schemaname,
        rec.tablename
      );
    END IF;
  END LOOP;
END $$;
