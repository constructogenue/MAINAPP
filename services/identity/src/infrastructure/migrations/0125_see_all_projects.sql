-- 0125 — Every role that already exists keeps every project.
--
-- Forward-only. Never edit this file.
--
-- ADR-0018 scopes a staff login to the projects whose team it is on, unless its role holds the new action
-- `see_all_projects` (RPT-C-13). `DEFAULT_ROLES` gives that action to every default role except the project manager,
-- site, engineer and designer, which covers a tenant provisioned from here on.
--
-- A tenant that already exists is different: no tenant has ever recorded a team member (nothing made one before
-- ADR-0018), so scoping its roles now would leave every site, engineer, designer and manager login with no project at
-- all on the day this runs. So every unretired role in every existing tenant is given the action, the default ones
-- and custom ones alike, whether or not a person has saved it: the grant preserves what each role already reached and
-- takes nothing away. A firm turns scoping on by filling its teams and unticking "See every project" on Settings ›
-- Roles. That default is the owner's to revisit (`docs/prompts/PROGRESS-fixes.md`, Decisions for the owner).
--
-- One tenant at a time through the tenant context, from `tenant_directory` (see 0120 for why). Idempotent.
-- Tested by `services/identity/tests/isolation/see-all-projects-0125.test.ts`.

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  FOR v_tenant IN SELECT d.tenant_id FROM tenancy.tenant_directory d ORDER BY d.tenant_id LOOP
    PERFORM set_config('app.tenant_id', v_tenant::text, true);

    INSERT INTO identity.role_grants (tenant_id, id, role_key, grant_kind, grant_key)
    SELECT c.tenant_id, gen_random_uuid(), c.role_key, 'action', 'see_all_projects'
      FROM identity.role_catalog c
     WHERE c.tenant_id = v_tenant
       AND c.retired_at IS NULL
    ON CONFLICT (tenant_id, role_key, grant_kind, grant_key) DO NOTHING;
  END LOOP;
END
$$;
