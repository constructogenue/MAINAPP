-- Rate limits, counted in Postgres.
--
-- Not in memory: API processes on Vercel share none, so a counter in one is a
-- limit per process, which is no limit. Not in Redis: there is none (ADR-0010).
--
-- THE SHAPE IS THE SIGN-IN BOOTSTRAP'S (0003). The sign-in buckets are counted
-- before any tenant is known, so a tenant table under FORCE RLS would return
-- nothing and refuse every write. The two wrong fixes are the ones 0003 names:
-- a BYPASSRLS role, or an unscoped grant to app_runtime. So: a table owned by
-- app_auth, RLS enabled and not forced, no policy, nothing granted to
-- app_runtime — reachable only through the two SECURITY DEFINER functions
-- below. The isolation suite holds it to that (BOOTSTRAP_TABLES).
--
-- A bucket is a string the host builds — `sign-in:identifier:<sha256>`,
-- `sign-in:address:<sha256>`, `api:<tenant>`, `invites:create:<tenant>`,
-- `invites:accept:<tenant>`. An identifier or an address is hashed before it
-- reaches this table, so the table holds no email and no IP address.
--
-- A window is fixed, aligned to the epoch: a bucket's count for the window
-- that `now()` falls in. Each window's count is kept in eight shards, and a hit
-- increments one chosen at random, so one tenant's concurrent API requests
-- contend on an eighth of the rows rather than all queueing on one. The count
-- is the shards' sum.

CREATE TABLE identity.rate_windows (
  bucket       text        NOT NULL,
  window_start timestamptz NOT NULL,
  shard        smallint    NOT NULL,
  hits         integer     NOT NULL,
  CONSTRAINT rate_windows_pkey PRIMARY KEY (bucket, window_start, shard),
  CONSTRAINT rate_windows_shard_check CHECK (shard BETWEEN 0 AND 7),
  CONSTRAINT rate_windows_bucket_check CHECK (length(bucket) BETWEEN 1 AND 200)
);

-- The sweep below deletes by age.
CREATE INDEX rate_windows_start_idx ON identity.rate_windows (window_start);

ALTER TABLE identity.rate_windows OWNER TO app_auth;
ALTER TABLE identity.rate_windows ENABLE ROW LEVEL SECURITY;
-- ENABLE without FORCE, and no policy, deliberately — as `principal_lookup`:
-- the owner is the only reader and writer, through the functions below.
REVOKE ALL ON identity.rate_windows FROM PUBLIC;

-- A hit: count one against the bucket's current window and answer whether the
-- count is within the limit, and how many seconds until the window ends.
--
-- Old windows go on write: every hit deletes windows that ended more than a
-- day ago (no window is longer than an hour), through the index, so the table
-- holds at most a day of windows and never grows without bound.
CREATE FUNCTION identity.rate_hit(p_bucket text, p_window_seconds integer, p_limit integer)
  RETURNS TABLE (allowed boolean, retry_after_seconds integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = identity, pg_temp
AS $$
DECLARE
  v_now   timestamptz := clock_timestamp();
  v_start timestamptz;
  v_total bigint;
BEGIN
  IF p_window_seconds NOT BETWEEN 1 AND 86400 OR p_limit < 1 THEN
    RAISE EXCEPTION 'rate_hit: a window of 1 to 86400 seconds and a limit of at least 1';
  END IF;
  v_start := to_timestamp(floor(extract(epoch FROM v_now) / p_window_seconds) * p_window_seconds);

  INSERT INTO identity.rate_windows AS w (bucket, window_start, shard, hits)
  VALUES (p_bucket, v_start, floor(random() * 8)::smallint, 1)
  ON CONFLICT (bucket, window_start, shard) DO UPDATE SET hits = w.hits + 1;

  SELECT coalesce(sum(hits), 0) INTO v_total
    FROM identity.rate_windows
   WHERE bucket = p_bucket AND window_start = v_start;

  DELETE FROM identity.rate_windows WHERE window_start < v_now - interval '1 day';

  allowed := v_total <= p_limit;
  retry_after_seconds := greatest(1, ceil(extract(epoch FROM (v_start + make_interval(secs => p_window_seconds) - v_now)))::integer);
  RETURN NEXT;
END
$$;

-- A look: the same answer without counting. Signing in counts only failures,
-- and a person who has failed too often is refused before the next attempt is
-- even checked — which needs the count without adding to it.
CREATE FUNCTION identity.rate_peek(p_bucket text, p_window_seconds integer, p_limit integer)
  RETURNS TABLE (allowed boolean, retry_after_seconds integer)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = identity, pg_temp
AS $$
DECLARE
  v_now   timestamptz := clock_timestamp();
  v_start timestamptz;
  v_total bigint;
BEGIN
  IF p_window_seconds NOT BETWEEN 1 AND 86400 OR p_limit < 1 THEN
    RAISE EXCEPTION 'rate_peek: a window of 1 to 86400 seconds and a limit of at least 1';
  END IF;
  v_start := to_timestamp(floor(extract(epoch FROM v_now) / p_window_seconds) * p_window_seconds);
  SELECT coalesce(sum(hits), 0) INTO v_total
    FROM identity.rate_windows
   WHERE bucket = p_bucket AND window_start = v_start;
  allowed := v_total < p_limit;
  retry_after_seconds := greatest(1, ceil(extract(epoch FROM (v_start + make_interval(secs => p_window_seconds) - v_now)))::integer);
  RETURN NEXT;
END
$$;

ALTER FUNCTION identity.rate_hit(text, integer, integer) OWNER TO app_auth;
ALTER FUNCTION identity.rate_peek(text, integer, integer) OWNER TO app_auth;
REVOKE ALL ON FUNCTION identity.rate_hit(text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION identity.rate_peek(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.rate_hit(text, integer, integer) TO app_runtime;
GRANT EXECUTE ON FUNCTION identity.rate_peek(text, integer, integer) TO app_runtime;

COMMENT ON TABLE identity.rate_windows IS
  'Rate-limit counters: one row per bucket, window and shard. Reachable only '
  'through identity.rate_hit and identity.rate_peek; buckets hold hashes, never '
  'an email or an address.';
