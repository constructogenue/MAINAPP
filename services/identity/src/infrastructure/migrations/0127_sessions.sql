-- Sessions: what a browser holds instead of a credential (RPT-B-2).
--
-- THE SHAPE IS THE SIGN-IN BOOTSTRAP'S (0003), as rate_windows is (0107). A
-- session is read before any tenant is known, and an operator's belongs to no
-- tenant, so a tenant table under FORCE RLS would return nothing. The two wrong
-- fixes are the ones 0003 names: a BYPASSRLS role, or an unscoped grant to
-- app_runtime. So: a table owned by app_auth, RLS enabled and not forced, no
-- policy, nothing granted to app_runtime, reachable only through the SECURITY
-- DEFINER functions below. The isolation suite holds it to that
-- (BOOTSTRAP_TABLES).
--
-- ONLY A HASH OF THE TOKEN IS KEPT. Whoever can read this table cannot sign in
-- as anybody in it, and a token is 32 random bytes, so a plain SHA-256 is enough:
-- there is nothing for a slower hash to protect that a guess could reach.
--
-- It holds the provider's external id, the one thing the resolver needs. Ending a
-- session deletes its row; there is no state in which an ended session is kept.

CREATE TABLE identity.sessions (
  token_hash  bytea       NOT NULL,
  external_id text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  CONSTRAINT sessions_pkey PRIMARY KEY (token_hash),
  CONSTRAINT sessions_token_hash_check CHECK (octet_length(token_hash) = 32),
  CONSTRAINT sessions_external_id_check CHECK (length(external_id) BETWEEN 1 AND 400)
);

-- Ending every session of one person, when they are disabled.
CREATE INDEX sessions_external_id_idx ON identity.sessions (external_id);
-- The sweep below deletes by age.
CREATE INDEX sessions_expires_idx ON identity.sessions (expires_at);

ALTER TABLE identity.sessions OWNER TO app_auth;
ALTER TABLE identity.sessions ENABLE ROW LEVEL SECURITY;
-- ENABLE without FORCE, and no policy, deliberately, as `principal_lookup`: the
-- owner is the only reader and writer, through the functions below.
REVOKE ALL ON identity.sessions FROM PUBLIC;

-- Old sessions go on write, as old rate windows do: every session opened deletes
-- those that have run out, through the index. A row that has run out and is not yet
-- swept answers nothing.
--
-- Opened only with no tenant set: the route that issues them runs before anybody is
-- resolved, so a statement inside a tenant's request has no business here, and
-- without this it could mint a session for anybody, with a token it chose.
CREATE FUNCTION identity.open_session(p_token_hash bytea, p_external_id text, p_seconds integer)
  RETURNS timestamptz
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = identity, pg_temp
AS $$
DECLARE
  v_expires timestamptz := clock_timestamp() + make_interval(secs => p_seconds);
BEGIN
  IF p_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'open_session: 1 to 86400 seconds';
  END IF;
  IF NULLIF(current_setting('app.tenant_id', true), '') IS NOT NULL THEN
    RAISE EXCEPTION 'open_session: not inside a tenant''s request';
  END IF;
  DELETE FROM identity.sessions WHERE expires_at < clock_timestamp();
  INSERT INTO identity.sessions (token_hash, external_id, expires_at)
  VALUES (p_token_hash, p_external_id, v_expires);
  RETURN v_expires;
END
$$;

CREATE FUNCTION identity.session_external_id(p_token_hash bytea)
  RETURNS text
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = identity, pg_temp
AS $$
  SELECT external_id FROM identity.sessions WHERE token_hash = p_token_hash AND expires_at > now()
$$;

CREATE FUNCTION identity.close_session(p_token_hash bytea)
  RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = identity, pg_temp
AS $$
  DELETE FROM identity.sessions WHERE token_hash = p_token_hash
$$;

-- Every session of one of this tenant's people: they have been disabled. Scoped by
-- the lookup, so a statement in one firm's request cannot end another firm's.
CREATE FUNCTION identity.close_sessions_of(p_external_id text)
  RETURNS void
  LANGUAGE sql
  VOLATILE
  SECURITY DEFINER
  SET search_path = identity, pg_temp
AS $$
  DELETE FROM identity.sessions s
   WHERE s.external_id = p_external_id
     AND EXISTS (
       SELECT 1 FROM identity.principal_lookup l
        WHERE l.external_id = p_external_id
          AND l.tenant_id = NULLIF(current_setting('app.tenant_id', true), '')::uuid
     )
$$;

ALTER FUNCTION identity.open_session(bytea, text, integer) OWNER TO app_auth;
ALTER FUNCTION identity.session_external_id(bytea) OWNER TO app_auth;
ALTER FUNCTION identity.close_session(bytea) OWNER TO app_auth;
ALTER FUNCTION identity.close_sessions_of(text) OWNER TO app_auth;
REVOKE ALL ON FUNCTION identity.open_session(bytea, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION identity.session_external_id(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION identity.close_session(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION identity.close_sessions_of(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.open_session(bytea, text, integer) TO app_runtime;
GRANT EXECUTE ON FUNCTION identity.session_external_id(bytea) TO app_runtime;
GRANT EXECUTE ON FUNCTION identity.close_session(bytea) TO app_runtime;
GRANT EXECUTE ON FUNCTION identity.close_sessions_of(text) TO app_runtime;

COMMENT ON TABLE identity.sessions IS
  'A browser''s session: the hash of its token and whose it is. Reachable only '
  'through identity.open_session, session_external_id, close_session and '
  'close_sessions_of; the token itself is held by the browser and nowhere else.';
