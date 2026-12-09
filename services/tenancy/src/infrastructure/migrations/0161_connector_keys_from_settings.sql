-- 0161 — an organisation issues, lists and revokes its own connector keys (RPT-A-3).
--
-- Forward-only. Never edit this file.
--
-- Nothing outside a test could put a row in `tenancy.connector_keys` (0002) or take one out, so the Tally connector could
-- never be paired. The table stays `app_auth`'s, and the runtime role still holds no grant on it (0005's reason: keys
-- readable before a tenant is known must not be readable by the role that serves untrusted requests). These three functions
-- are the only way in, each within the tenant the request has set and never another: the API mints the key, shows its
-- plaintext once, and hands this only its prefix and its SHA-256 (`services/tenancy/src/domain/connector-key.ts`). No hash
-- comes back out of any of them. Who may call them is the API's rule (`manage_settings`, route-grants.ts).

CREATE FUNCTION tenancy.issue_connector_key(p_id uuid, p_prefix text, p_hash bytea, p_label text)
  RETURNS TABLE (id uuid, key_prefix text, label text, created_at timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = tenancy, pg_temp
AS $$
DECLARE
  v_tenant uuid := tenancy.current_tenant_id();
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'a connector key is issued within a tenant' USING ERRCODE = '42501';
  END IF;
  IF p_prefix !~ '^[A-Za-z0-9]{8}$' OR length(p_hash) <> 32 THEN
    RAISE EXCEPTION 'not a connector key''s prefix and SHA-256' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    INSERT INTO tenancy.connector_keys AS k (id, tenant_id, key_prefix, key_hash, label)
    VALUES (p_id, v_tenant, p_prefix, p_hash, btrim(COALESCE(p_label, '')))
    RETURNING k.id, k.key_prefix, k.label, k.created_at;
END;
$$;

CREATE FUNCTION tenancy.revoke_connector_key(p_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = tenancy, pg_temp
AS $$
DECLARE
  v_tenant uuid := tenancy.current_tenant_id();
  v_done boolean;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'a connector key is revoked within a tenant' USING ERRCODE = '42501';
  END IF;
  UPDATE tenancy.connector_keys k SET revoked_at = now()
   WHERE k.id = p_id AND k.tenant_id = v_tenant AND k.revoked_at IS NULL;
  GET DIAGNOSTICS v_done = ROW_COUNT;
  RETURN v_done;
END;
$$;

CREATE FUNCTION tenancy.list_connector_keys()
  RETURNS TABLE (id uuid, key_prefix text, label text, created_at timestamptz, expires_at timestamptz, revoked_at timestamptz)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = tenancy, pg_temp
AS $$
  SELECT k.id, k.key_prefix, k.label, k.created_at, k.expires_at, k.revoked_at
    FROM tenancy.connector_keys k
   WHERE k.tenant_id = tenancy.current_tenant_id()
   ORDER BY k.created_at DESC, k.id
$$;

ALTER FUNCTION tenancy.issue_connector_key(uuid, text, bytea, text) OWNER TO app_auth;
ALTER FUNCTION tenancy.revoke_connector_key(uuid) OWNER TO app_auth;
ALTER FUNCTION tenancy.list_connector_keys() OWNER TO app_auth;
REVOKE ALL ON FUNCTION tenancy.issue_connector_key(uuid, text, bytea, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION tenancy.revoke_connector_key(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION tenancy.list_connector_keys() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tenancy.issue_connector_key(uuid, text, bytea, text) TO app_runtime;
GRANT EXECUTE ON FUNCTION tenancy.revoke_connector_key(uuid) TO app_runtime;
GRANT EXECUTE ON FUNCTION tenancy.list_connector_keys() TO app_runtime;

COMMENT ON FUNCTION tenancy.issue_connector_key(uuid, text, bytea, text) IS
  'Records a connector key for the current tenant (RPT-A-3): its prefix and SHA-256 only, the plaintext shown once by the API.';
COMMENT ON FUNCTION tenancy.revoke_connector_key(uuid) IS
  'Revokes one of the current tenant''s connector keys; true when it was live.';
COMMENT ON FUNCTION tenancy.list_connector_keys() IS
  'The current tenant''s connector keys, with no hash.';
