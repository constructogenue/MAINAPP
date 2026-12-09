-- The tenants a job works through, one at a time (§12 row 36).
--
-- A job that touches every tenant — the idempotency-key purge today — has to
-- know which tenants there are, and the runtime role cannot say: `tenancy.tenants`
-- is under the policy pair, and a connection with no tenant set reads none of
-- it. The worker used to answer that by connecting as the superuser, which
-- ignores row-level security everywhere, so the purge's `withTenant` scoped
-- nothing and its first tenant's pass deleted every tenant's keys.
--
-- This is the narrow door instead: ids, and nothing else, from the platform's
-- directory (every tenant `tenancy.provision_tenant` made), through a SECURITY
-- DEFINER function owned by `app_auth`, like `resolve_principal` and
-- `list_tenants`. The worker then connects as `app_runtime` and works each
-- tenant with that tenant set, as a request would.
--
-- What it gives away: the runtime role can count the tenants and learn their
-- ids. An id is a uuid and opens nothing — a tenant's rows are behind the
-- policy pair, whose limit is stated in the tenant-table skill (anyone who can
-- run SQL as the runtime role can already set any tenant id). No slug, no name.
--
-- What it does not reach: a tenant with no directory row, which is one not made
-- by `provision_tenant`. Every demo and production tenant is; a tenant written
-- straight into the table (a test fixture) is not, and no job reaches it.

CREATE FUNCTION tenancy.tenant_ids_for_jobs()
  RETURNS SETOF uuid
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT d.tenant_id FROM tenancy.tenant_directory d ORDER BY d.tenant_id
$$;

ALTER FUNCTION tenancy.tenant_ids_for_jobs() OWNER TO app_auth;
REVOKE ALL ON FUNCTION tenancy.tenant_ids_for_jobs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.tenant_ids_for_jobs() TO app_runtime;
