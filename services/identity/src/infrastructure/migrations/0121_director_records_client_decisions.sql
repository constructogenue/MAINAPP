-- 0121 — The director role holds `record_client_decision`.
--
-- Forward-only. Never edit this file.
--
-- Recording a client's decision on a variation raises the contract value, and the staff route recorded it for any
-- staff login that typed a name (RPT-C-28). It now needs `record_client_decision`, a power `DEFAULT_ROLES` gives the
-- director, which covers a tenant provisioned from here on. This gives it to every tenant that already exists.
--
-- Only a director role still as it was seeded, by the same rule as 0120: a role someone saved on Settings › Roles
-- (any `confirmed` grant, or none at all) carries a human's answer and is left alone; a retired role is left alone.
-- One tenant at a time through the tenant context, from `tenant_directory` (see 0120 for why). Idempotent.

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT d.tenant_id FROM tenancy.tenant_directory d ORDER BY d.tenant_id LOOP
    PERFORM set_config('app.tenant_id', v_tenant::text, true);

    INSERT INTO identity.role_grants (tenant_id, id, role_key, grant_kind, grant_key)
    SELECT c.tenant_id, gen_random_uuid(), c.role_key, 'action', 'record_client_decision'
      FROM identity.role_catalog c
     WHERE c.tenant_id = v_tenant
       AND c.role_key = 'director'
       AND c.retired_at IS NULL
       AND EXISTS (SELECT 1 FROM identity.role_grants x WHERE x.tenant_id = c.tenant_id AND x.role_key = c.role_key)
       AND NOT EXISTS (
         SELECT 1 FROM identity.role_grants x
          WHERE x.tenant_id = c.tenant_id AND x.role_key = c.role_key AND x.status = 'confirmed'
       )
    ON CONFLICT (tenant_id, role_key, grant_kind, grant_key) DO NOTHING;
  END LOOP;
END
$$;
