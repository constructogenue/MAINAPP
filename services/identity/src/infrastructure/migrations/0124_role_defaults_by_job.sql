-- 0124 — The default roles' grants follow each role's job.
--
-- Forward-only. Never edit this file.
--
-- The ten default roles shared eleven modules, carried from the legacy's floor, so each role's menu was mostly other
-- people's work (N-06): site saw the sales pipeline and client billing but not the orders due on site, sales and
-- designer saw stock and imprest. Two grants were also missing: the administrator could not raise the order its own
-- Today offered, so a new firm's only user could not raise one at all (N-05, whose Expected is that the first
-- administrator can; `demo-principals.mjs` refuses the administrator only approving an order it raised), and finance held
-- the Reports module without "See analytics", which its pages need (CF-RG-79). `DEFAULT_ROLES` now carries the corrected set, which covers a
-- tenant provisioned from here on. This gives it to every tenant that already exists:
--
--   admin      + action  create_po
--   finance    + action  view_analytics
--   site       + module  purchase_orders        - module crm
--   engineer   + module  purchase_orders        - module crm
--   sales      - modules boq, change_orders, client_billing, design_build, documents, inventory, project_team,
--                        site_controls          (Today and Sales: dashboard, crm, estimation)
--   designer   - modules inventory, site_controls (it keeps client_billing: Client actions answers to it)
--
-- Only a role still as it was seeded, by the rule of 0120 and 0121: a role someone has saved on Settings › Roles
-- carries a human's answer (any `confirmed` grant, or none at all), and is left alone; a retired role is left alone.
-- One tenant at a time through the tenant context, from `tenant_directory` (see 0120 for why). Idempotent: an add is
-- ON CONFLICT DO NOTHING, a removal deletes what is there.
-- Tested by `services/identity/tests/isolation/role-defaults-0124.test.ts`.

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT d.tenant_id FROM tenancy.tenant_directory d ORDER BY d.tenant_id LOOP
    PERFORM set_config('app.tenant_id', v_tenant::text, true);

    WITH seeded AS (
      SELECT c.role_key
        FROM identity.role_catalog c
       WHERE c.tenant_id = v_tenant
         AND c.retired_at IS NULL
         AND EXISTS (SELECT 1 FROM identity.role_grants x WHERE x.tenant_id = c.tenant_id AND x.role_key = c.role_key)
         AND NOT EXISTS (
           SELECT 1 FROM identity.role_grants x
            WHERE x.tenant_id = c.tenant_id AND x.role_key = c.role_key AND x.status = 'confirmed'
         )
    )
    INSERT INTO identity.role_grants (tenant_id, id, role_key, grant_kind, grant_key)
    SELECT v_tenant, gen_random_uuid(), g.role_key, g.kind, g.key
      FROM (VALUES
              ('admin', 'action', 'create_po'),
              ('finance', 'action', 'view_analytics'),
              ('site', 'module', 'purchase_orders'),
              ('engineer', 'module', 'purchase_orders')
           ) AS g (role_key, kind, key)
      JOIN seeded s ON s.role_key = g.role_key
    ON CONFLICT (tenant_id, role_key, grant_kind, grant_key) DO NOTHING;

    -- judged before the deletes below: a removal leaves a seeded role with grants, so it stays seeded either way
    WITH seeded AS (
      SELECT c.role_key
        FROM identity.role_catalog c
       WHERE c.tenant_id = v_tenant
         AND c.retired_at IS NULL
         AND EXISTS (SELECT 1 FROM identity.role_grants x WHERE x.tenant_id = c.tenant_id AND x.role_key = c.role_key)
         AND NOT EXISTS (
           SELECT 1 FROM identity.role_grants x
            WHERE x.tenant_id = c.tenant_id AND x.role_key = c.role_key AND x.status = 'confirmed'
         )
    )
    DELETE FROM identity.role_grants r
     USING (VALUES
              ('site', 'crm'),
              ('engineer', 'crm'),
              ('sales', 'boq'), ('sales', 'change_orders'), ('sales', 'client_billing'), ('sales', 'design_build'),
              ('sales', 'documents'), ('sales', 'inventory'), ('sales', 'project_team'), ('sales', 'site_controls'),
              ('designer', 'inventory'), ('designer', 'site_controls')
           ) AS g (role_key, key),
           seeded s
     WHERE r.tenant_id = v_tenant
       AND r.role_key = g.role_key
       AND s.role_key = g.role_key
       AND r.grant_kind = 'module'
       AND r.grant_key = g.key;
  END LOOP;
END
$$;
