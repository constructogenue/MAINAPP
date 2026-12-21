-- Add optional password authentication to identity.principals so invited employees
-- can activate their account by setting a password directly from the invite email link
-- and sign in with email + password (no shared test-key or pasted credential strings).

ALTER TABLE identity.principals
  ADD COLUMN IF NOT EXISTS password_hash text;

CREATE OR REPLACE FUNCTION identity.resolve_password_principal(p_email text)
RETURNS TABLE (
  tenant_id     uuid,
  principal_id  uuid,
  external_id   text,
  password_hash text,
  disabled      boolean
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = identity, pg_temp
AS $$
  SELECT p.tenant_id, p.id, p.external_id, p.password_hash, (p.disabled_at IS NOT NULL) AS disabled
    FROM identity.principals p
   WHERE lower(p.email) = lower(btrim(p_email))
     AND p.password_hash IS NOT NULL
   ORDER BY p.disabled_at IS NULL DESC, p.created_at DESC
   LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION identity.set_principal_password(
  p_tenant_id     uuid,
  p_principal_id  uuid,
  p_password_hash text
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = identity, pg_temp
AS $$
  UPDATE identity.principals
     SET password_hash = p_password_hash
   WHERE tenant_id = p_tenant_id
     AND id = p_principal_id;
$$;

GRANT EXECUTE ON FUNCTION identity.resolve_password_principal(text) TO app_runtime;
GRANT EXECUTE ON FUNCTION identity.set_principal_password(uuid, uuid, text) TO app_runtime;
