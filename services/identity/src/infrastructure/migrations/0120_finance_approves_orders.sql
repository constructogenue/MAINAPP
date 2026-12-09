-- 0120 — The finance role reaches Purchase orders and holds approve_po.
--
-- Forward-only. Never edit this file.
--
-- The default purchase-order chain sends every order to `finance`
-- (`packages/contracts/src/authz.ts`, DEFAULT_CHAINS), and the default
-- `finance` role held neither the `purchase_orders` module nor `approve_po`.
-- Nothing checked either grant, so it went unnoticed; the day the server checks
-- them (RPT-B-1, N-01), no order on a default chain could be approved without
-- someone editing the roles first (CF-RG-101). DEFAULT_ROLES now carries both,
-- which covers a tenant provisioned from here on. This gives them to every
-- tenant that already exists, as `provisional` grants like the rest of the
-- seeded set.
--
-- Only a finance role still as it was seeded. A role someone has saved on
-- Settings › Roles carries a human's answer to PO-13, and that answer is theirs
-- to change, not a migration's. Saving replaces the role's grants with
-- `confirmed` ones (`setRoleGrants`), so a saved role is recognised two ways:
-- any `confirmed` grant, or no grant at all (saved empty: a seeded finance role
-- always carries the baseline modules). A retired role grants nothing and is
-- left alone.
--
-- `role_grants` is FORCE RLS and the migrator holds no BYPASSRLS, so the rows
-- are reached one tenant at a time, through the tenant context, as
-- `provision_tenant` does (0026). The tenants come from `tenant_directory`,
-- read through the migrator's membership of `app_auth`; an organisation made
-- before 0026 is absent from it (see 0026) and keeps its grants until its
-- administrator adds them on Settings › Roles. The context is LOCAL, so it ends
-- with the runner's transaction for this file.
--
-- Idempotent: ON CONFLICT DO NOTHING against `role_grants_unique`.
-- Tested by `services/identity/tests/isolation/finance-grants-0120.test.ts`.

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT d.tenant_id FROM tenancy.tenant_directory d ORDER BY d.tenant_id LOOP
    PERFORM set_config('app.tenant_id', v_tenant::text, true);

    INSERT INTO identity.role_grants (tenant_id, id, role_key, grant_kind, grant_key)
    SELECT c.tenant_id, gen_random_uuid(), c.role_key, g.kind, g.key
      FROM identity.role_catalog c
     CROSS JOIN (VALUES ('module', 'purchase_orders'), ('action', 'approve_po')) AS g (kind, key)
     WHERE c.tenant_id = v_tenant
       AND c.role_key = 'finance'
       AND c.retired_at IS NULL
       AND EXISTS (
         SELECT 1 FROM identity.role_grants x
          WHERE x.tenant_id = c.tenant_id AND x.role_key = c.role_key
       )
       AND NOT EXISTS (
         SELECT 1 FROM identity.role_grants x
          WHERE x.tenant_id = c.tenant_id AND x.role_key = c.role_key AND x.status = 'confirmed'
       )
    ON CONFLICT (tenant_id, role_key, grant_kind, grant_key) DO NOTHING;
  END LOOP;
END
$$;
